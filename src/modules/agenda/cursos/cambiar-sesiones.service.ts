import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { correrDia } from '../../registros/dominio/sesiones';
import { falta, noEncontrado, regla, sinTransicion, versionVieja } from '../agenda.errores';
import { aHora, aMinutos, diasEntre, sumarDias } from '../dominio/fechas';
import { AHORA } from '../servicios/citas.lectura';
import { MotorAgendaService, Turno } from '../servicios/motor-agenda.service';
import { PedidoService } from '../servicios/pedido.service';
import type { Db, SesionAgenda } from '../servicios/sesion-agenda.service';
import { ChoquesDeCursoService } from './choques-de-curso';
import { CursoRegla, guardarRegla, leerCurso } from './curso-regla';
import type { CambiarSesionDto, CambiosSesionDto, CancelarSesionDto } from './dto';
import { NO_ESTA, SesionCursoLectura } from './sesion-curso.lectura';
import {
  anotarMotivo,
  cancelarSesiones,
  cursoDeSesion,
  guardarSesiones,
  leerSesiones,
  seCambia,
  SesionFila,
} from './sesiones.repository';

interface Tomada {
  curso: CursoRegla;
  tocada: SesionFila;
  /** La tocada y las demás a las que llega el cambio. */
  alcanzadas: SesionFila[];
  todas: SesionFila[];
}
/** Cuánto se corre cada clase: días, y minutos de inicio y de fin. */
interface Corrimiento {
  dias: number;
  inicio: number;
  fin: number;
}

/** Mover, cambiar o cancelar una clase de un curso, las siguientes o todas las que faltan. Todo o nada. */
@Injectable()
export class CambiarSesionesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly motor: MotorAgendaService,
    private readonly pedidos: PedidoService,
    private readonly choques: ChoquesDeCursoService,
    private readonly lectura: SesionCursoLectura,
  ) {}

  /** Lo mismo que cambiar, sin guardar. */
  async revisar(sesion: SesionAgenda, id: string, cuerpo: CambiarSesionDto) {
    const db = this.dataSource;
    const [{ ahora }] = (await db.query(`SELECT to_char(${AHORA}, 'YYYY-MM-DD"T"HH24:MI:SS') AS ahora`)) as Array<{
      ahora: string;
    }>;
    const { cambian, revision } = await this.preparar(db, sesion, ahora, id, cuerpo, false);
    return { total: cambian.length, ...revision };
  }

  cambiar(sesion: SesionAgenda, id: string, cuerpo: CambiarSesionDto, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'curso.cambiar', solicitud, { id, ...cuerpo }, async (turno) => {
      const { manager, ahora } = turno;
      const alcance = cuerpo.alcance ?? 'ESTA';
      const { tomada, corre, cambian, quedan, revision } = await this.preparar(
        manager,
        sesion,
        ahora,
        id,
        cuerpo,
        true,
      );
      this.choques.exigir(revision);
      await guardarSesiones(manager, sesion.idPersona, cambian);
      if (alcance !== 'ESTA' && cambian.length && (corre.dias || corre.inicio || corre.fin)) {
        await guardarSesiones(manager, sesion.idPersona, quedan);
        await this.correrRegla(turno, tomada, corre, cambian);
      }
      if (cuerpo.motivo) await anotarMotivo(manager, id, { motivo: cuerpo.motivo, alcance, clases: cambian.length });
      return { total: cambian.length, sesion: await this.lectura.una(manager, sesion, id) };
    });
  }

  cancelar(sesion: SesionAgenda, id: string, cuerpo: CancelarSesionDto, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'curso.cancelar', solicitud, { id, ...cuerpo }, async (turno) => {
      const { manager } = turno;
      const alcance = cuerpo.alcance ?? 'ESTA';
      const tomada = await this.tomar(manager, sesion, id, cuerpo.version, alcance, true);
      const { curso, tocada, alcanzadas, todas } = tomada;
      const ids = alcanzadas.map((una) => una.id);
      await cancelarSesiones(manager, sesion.idPersona, ids, cuerpo.motivo);
      const quedan = todas.filter((una) => una.viva && !ids.includes(una.id));
      await guardarRegla(
        manager,
        sesion.idPersona,
        curso,
        alcance === 'ESTA'
          ? { ...curso, sin: [...curso.sin, tocada.fechaRegla ?? tocada.fecha] }
          : // El curso termina en la última que queda; si no queda ninguna, ya no admite matrículas.
            {
              ...curso,
              tras: curso.tras === null ? null : quedan.length || null,
              fin: quedan.length ? quedan[quedan.length - 1].fecha : sumarDias(turno.hoy, -1),
            },
      );
      return { canceladas: ids.length, sesion: await this.lectura.una(manager, sesion, id) };
    });
  }

  private async preparar(
    db: Db,
    sesion: SesionAgenda,
    ahora: string,
    id: string,
    cuerpo: CambiarSesionDto,
    bloquear: boolean,
  ) {
    const { cambios } = cuerpo;
    if (!Object.values(cambios).some((valor) => valor !== undefined)) throw falta('cambios', 'Indica qué cambia.');
    const tomada = await this.tomar(db, sesion, id, cuerpo.version, cuerpo.alcance ?? 'ESTA', bloquear);
    const { tocada, alcanzadas } = tomada;
    const fecha = cambios.fecha && this.pedidos.fechaReal(cambios.fecha, 'fecha', ahora.slice(0, 10));
    const corre: Corrimiento = {
      dias: fecha ? diasEntre(tocada.fecha, fecha) : 0,
      inicio: cambios.hora_inicio ? aMinutos(cambios.hora_inicio) - aMinutos(tocada.desde) : 0,
      fin: cambios.hora_fin ? aMinutos(cambios.hora_fin) - aMinutos(tocada.hasta) : 0,
    };
    await this.referencias(db, sesion, alcanzadas, cambios);
    const saltar = new Set(cuerpo.saltar ?? []);
    const sola = (cuerpo.alcance ?? 'ESTA') === 'ESTA';
    const pares = alcanzadas.map((una) => ({ antes: una, despues: mover(una, corre, cambios, sola) }));
    const cambian = pares.filter(({ antes, despues }) => !saltar.has(despues.fecha) && distinta(antes, despues));
    // Las que faltan y se quedan en su lugar recuerdan el día que les tocaría: son la excepción de la repetición nueva.
    const mueven = new Set(cambian.map(({ antes }) => antes));
    const quedan = tomada.todas
      .filter((una) => seCambia(una) && !mueven.has(una))
      .map((una) => ({ ...una, fechaRegla: sumarDias(una.fechaRegla ?? una.fecha, corre.dias) }));
    const sinLugar = cambian.filter(({ antes, despues }) => ocupaDistinto(antes, despues));
    const revision = await this.choques.revisar(
      db,
      sesion,
      ahora,
      tomada.curso.id,
      sinLugar.map(({ despues }) => despues),
      cambian.map(({ antes }) => antes.id),
    );
    return { tomada, corre, cambian: cambian.map(({ despues }) => despues), quedan, revision };
  }

  private async tomar(
    db: Db,
    sesion: SesionAgenda,
    id: string,
    version: number,
    alcance: 'ESTA' | 'SIGUIENTES' | 'TODAS',
    bloquear: boolean,
  ): Promise<Tomada> {
    const idCurso = await cursoDeSesion(db, id);
    if (!idCurso) throw noEncontrado(NO_ESTA);
    const curso = await leerCurso(db, idCurso, bloquear);
    const todas = await leerSesiones(db, idCurso, bloquear);
    const posicion = todas.findIndex((una) => una.id === id);
    const tocada = todas[posicion];
    if (!curso || !tocada) throw noEncontrado(NO_ESTA);
    if (tocada.version !== version) throw versionVieja(await this.lectura.una(db, sesion, id));
    if (!seCambia(tocada)) throw sinTransicion(porQueNo(tocada));
    const alcanzadas = todas.filter(
      (una, i) => una === tocada || (alcance !== 'ESTA' && seCambia(una) && (alcance === 'TODAS' || i > posicion)),
    );
    return { curso, tocada, alcanzadas, todas };
  }

  private referencias(db: Db, sesion: SesionAgenda, alcanzadas: SesionFila[], { id_tutor, id_aula }: CambiosSesionDto) {
    const tutor = id_tutor && alcanzadas.some(({ idTutor }) => idTutor !== id_tutor) ? [id_tutor] : [];
    const aula = id_aula && alcanzadas.some(({ idAula }) => idAula !== id_aula) ? id_aula : undefined;
    return this.pedidos.referencias(db, sesion, { tutores: tutor, aula });
  }

  /** La repetición guardada sigue a sus clases: así alargar el curso después no las devuelve a su lugar. */
  private async correrRegla(
    { manager, sesion, hoy }: Turno,
    { curso, tocada, todas }: Tomada,
    corre: Corrimiento,
    cambian: SesionFila[],
  ) {
    const nuevas = new Map(cambian.map((una) => [una.id, una]));
    const vivas = todas.filter(({ viva }) => viva);
    const fechas = vivas.map((una) => (nuevas.get(una.id) ?? una).fecha).sort();
    const ultima = fechas[fechas.length - 1];
    const movido = curso.fin && sumarDias(curso.fin, corre.dias);
    const enteras = vivas.every(({ id }) => nuevas.has(id));
    await guardarRegla(manager, sesion.idPersona, curso, {
      ...curso,
      turnos: curso.turnos.map((turno) => {
        const [inicio, fin] = [aMinutos(turno.desde) + corre.inicio, aMinutos(turno.hasta) + corre.fin];
        const cabe = inicio >= 0 && fin > inicio && fin < 24 * 60;
        return {
          dia: correrDia(turno.dia, corre.dias),
          desde: cabe ? aHora(inicio) : turno.desde,
          hasta: cabe ? aHora(fin) : turno.hasta,
        };
      }),
      inicio: enteras && curso.inicio ? sumarDias(curso.inicio, corre.dias) : curso.inicio,
      fin: curso.tras !== null || !movido || movido < ultima ? ultima : movido,
      sin: curso.sin.map((fecha) => (fecha >= hoy ? sumarDias(fecha, corre.dias) : fecha)),
      base: sumarDias(tocada.fechaRegla ?? tocada.fecha, corre.dias),
    });
  }
}

function mover(una: SesionFila, corre: Corrimiento, cambios: CambiosSesionDto, sola: boolean): SesionFila {
  const [inicio, fin] = [aMinutos(una.desde) + corre.inicio, aMinutos(una.hasta) + corre.fin];
  if (inicio < 0 || fin >= 24 * 60) {
    throw regla('FUERA_DE_HORARIO', 'hora_fin', `La clase del ${una.fecha} pasaría a otro día. Cámbiala aparte.`);
  }
  if (fin <= inicio) throw regla('FUERA_DE_HORARIO', 'hora_fin', 'La clase debe terminar después de empezar.');
  const modalidad = cambios.modalidad ?? una.modalidad;
  const idAula = cambios.id_aula === undefined ? una.idAula : cambios.id_aula;
  const seMueve = corre.dias !== 0 || corre.inicio !== 0 || corre.fin !== 0;
  const suya = una.fechaRegla ?? una.fecha;
  return {
    ...una,
    ...{ fecha: sumarDias(una.fecha, corre.dias), desde: aHora(inicio), hasta: aHora(fin), modalidad },
    idTutor: cambios.id_tutor === undefined ? una.idTutor : cambios.id_tutor,
    idAula: modalidad === 'Online' ? null : idAula,
    fechaRegla: sola ? (seMueve ? suya : una.fechaRegla) : una.fechaRegla && sumarDias(una.fechaRegla, corre.dias),
  };
}

const ocupaDistinto = (a: SesionFila, b: SesionFila) =>
  a.fecha !== b.fecha || a.desde !== b.desde || a.hasta !== b.hasta || a.idTutor !== b.idTutor || a.idAula !== b.idAula;
const distinta = (a: SesionFila, b: SesionFila) => ocupaDistinto(a, b) || a.modalidad !== b.modalidad;

function porQueNo({ viva, empezo, anotada, pagada }: SesionFila): string {
  if (!viva) return 'Esta clase está cancelada.';
  if (pagada) return 'Esta clase ya está en un pago al tutor: no se cambia.';
  if (anotada) return 'Esta clase ya tiene asistencia: no se cambia.';
  if (empezo) return 'Esta clase ya empezó: solo se cambian las que faltan.';
  return 'Solo se cambia una clase programada.';
}
