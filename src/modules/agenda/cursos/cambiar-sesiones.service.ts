import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { correrDia, siguenJuntos } from '../../registros/dominio/sesiones';
import { falta, noEncontrado, regla, sinTransicion, versionVieja } from '../agenda.errores';
import { aHora, aMinutos, diasEntre, sumarDias } from '../dominio/fechas';
import { AHORA } from '../servicios/citas.lectura';
import { AvisosTutorService } from '../servicios/avisos-tutor.service';
import { MotorAgendaService, Turno } from '../servicios/motor-agenda.service';
import { PedidoService } from '../servicios/pedido.service';
import type { Db, SesionAgenda } from '../servicios/sesion-agenda.service';
import { MAXIMO_DIAS } from '../../registros/dominio/repeticion';
import { ChoquesDeCursoService } from './choques-de-curso';
import { CursoRegla, guardarRegla, leerCurso } from './curso-regla';
import type { CambiarSesionDto, CambiosSesionDto, CancelarSesionDto } from './dto';
import { repartir, sinClases, suDia, ultimaDe } from './reparto';
import { NO_ESTA, SesionCursoLectura } from './sesion-curso.lectura';
import {
  anotarMotivo,
  cancelarSesiones,
  cursoDeSesion,
  guardarSesiones,
  leerSesiones,
  seCambia,
  seCancela,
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
    private readonly avisos: AvisosTutorService,
  ) {}

  /** Lo mismo que cambiar, sin guardar. */
  async revisar(sesion: SesionAgenda, id: string, cuerpo: CambiarSesionDto) {
    const db = this.dataSource;
    const [{ ahora }] = (await db.query(`SELECT to_char(${AHORA}, 'YYYY-MM-DD"T"HH24:MI:SS') AS ahora`)) as Array<{
      ahora: string;
    }>;
    const { cambian, revision } = await this.preparar(db, sesion, ahora, id, cuerpo, false);
    const fechas = { creadas: [], cambiadas: cambian.map(({ fecha }) => fecha), canceladas: [] };
    return { total: cambian.length, fechas, ...revision };
  }

  cambiar(sesion: SesionAgenda, id: string, cuerpo: CambiarSesionDto, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'curso.cambiar', solicitud, { id, ...cuerpo }, async (turno) => {
      const { manager, ahora } = turno;
      const alcance = cuerpo.alcance ?? 'ESTA';
      const { tomada, corre, cambian, revision } = await this.preparar(manager, sesion, ahora, id, cuerpo, true);
      this.choques.exigir(revision);
      await guardarSesiones(manager, sesion.idPersona, cambian);
      if (cambian.length && (corre.dias || corre.inicio || corre.fin)) {
        await this.ajustarRegla(turno, tomada, alcance === 'ESTA' ? null : corre, cambian);
      }
      const antes = new Map(tomada.alcanzadas.map((una) => [una.id, una]));
      await this.avisos.avisar(
        turno,
        'SESION',
        cambian.map((una) => ({ antes: ladoDe(antes.get(una.id) as SesionFila), despues: ladoDe(una) })),
      );
      if (cuerpo.motivo) await anotarMotivo(manager, id, { motivo: cuerpo.motivo, alcance, clases: cambian.length });
      return { total: cambian.length, sesion: await this.lectura.una(manager, sesion, id) };
    });
  }

  cancelar(sesion: SesionAgenda, id: string, cuerpo: CancelarSesionDto, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'curso.cancelar', solicitud, { id, ...cuerpo }, async (turno) => {
      const { manager } = turno;
      const alcance = cuerpo.alcance ?? 'ESTA';
      const tomada = await this.tomar(
        manager,
        sesion,
        id,
        cuerpo.version,
        alcance,
        true,
        alcance === 'ESTA' ? seCancela : seCambia,
      );
      const { curso, tocada, alcanzadas, todas } = tomada;
      const ids = alcanzadas.map((una) => una.id);
      await cancelarSesiones(manager, sesion.idPersona, ids, cuerpo.motivo);
      const vivas = todas.filter(({ viva }) => viva);
      const quedan = vivas.filter(({ id: suyo }) => !ids.includes(suyo));
      const [antes, ultima] = [ultimaDe(vivas), ultimaDe(quedan)];
      // Las que ya no se daban siguen sin darse, aunque el curso termine antes y se alargue después.
      const { suyos, otros } = sinClases(curso, vivas, turno.hoy);
      await guardarRegla(manager, sesion.idPersona, curso, {
        ...curso,
        sin: [...suyos, ...otros, ...(alcance === 'ESTA' ? [suDia(tocada)] : [])],
        tras: curso.tras === null ? null : quedan.length || null,
        // Termina en la última que queda; si no queda ninguna, ya no admite matrículas.
        fin: alcance === 'ESTA' && ultima === antes ? curso.fin : (ultima ?? sumarDias(turno.hoy, -1)),
      });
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
    this.exigirRepetible(tomada, corre, cambian, sola);
    const sinLugar = cambian.filter(({ antes, despues }) => ocupaDistinto(antes, despues));
    const revision = await this.choques.revisar(
      db,
      sesion,
      ahora,
      tomada.curso.id,
      sinLugar.map(({ despues }) => despues),
      cambian.map(({ antes }) => antes.id),
      tomada.todas.filter((una) => una.viva && !sinLugar.some(({ antes }) => antes === una)),
    );
    return { tomada, corre, cambian: cambian.map(({ despues }) => despues), revision };
  }

  private async tomar(
    db: Db,
    sesion: SesionAgenda,
    id: string,
    version: number,
    alcance: 'ESTA' | 'SIGUIENTES' | 'TODAS',
    bloquear: boolean,
    sePuede = seCambia,
  ): Promise<Tomada> {
    const idCurso = await cursoDeSesion(db, id);
    if (!idCurso) throw noEncontrado(NO_ESTA);
    const curso = await leerCurso(db, idCurso, bloquear);
    const todas = await leerSesiones(db, idCurso, bloquear);
    const posicion = todas.findIndex((una) => una.id === id);
    const tocada = todas[posicion];
    if (!curso || !tocada) throw noEncontrado(NO_ESTA);
    if (tocada.version !== version) throw versionVieja(await this.lectura.una(db, sesion, id));
    if (!sePuede(tocada)) throw sinTransicion(porQueNo(tocada));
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

  /** Un curso dura un año como máximo, y sus días se corren juntos. */
  private exigirRepetible(
    { curso, todas }: Tomada,
    { dias }: Corrimiento,
    cambian: Array<{ antes: SesionFila; despues: SesionFila }>,
    sola: boolean,
  ) {
    if (!dias) return;
    if (!sola && curso.cadaSemanas > 1 && !siguenJuntos(curso.turnos, dias)) {
      const mensaje = `Este curso va cada ${curso.cadaSemanas} semanas en varios días, y al correrlos quedarían en semanas distintas. Muévelo dentro de la misma semana, o cambia sus días en la repetición del curso.`;
      throw regla('REGLA_NO_CUMPLIDA', 'fecha', mensaje);
    }
    const vivas = todas.filter(({ viva }) => viva);
    const inicio = curso.inicio ?? vivas[0].fecha;
    const tope = sumarDias(cambian.length === vivas.length ? sumarDias(inicio, dias) : inicio, MAXIMO_DIAS);
    if (cambian.some(({ despues }) => despues.fecha > tope)) {
      throw regla('REGLA_NO_CUMPLIDA', 'fecha', 'Un curso dura como máximo un año. Elige una fecha más cercana.');
    }
  }

  /**
   * La repetición guardada sigue a sus clases. Con `corre`, empieza una nueva desde la primera que se movió: las de
   * antes, y las que se saltaron, quedan fuera de ella y nadie las toca al alargar el curso.
   */
  private async ajustarRegla(
    { manager, sesion, hoy }: Turno,
    { curso, todas }: Tomada,
    corre: Corrimiento | null,
    cambian: SesionFila[],
  ) {
    const nuevas = new Map(cambian.map((una) => [una.id, una]));
    const vivas = todas.filter(({ viva }) => viva);
    const quedan = vivas.map((una) => nuevas.get(una.id) ?? una);
    const ultima = ultimaDe(quedan) as string;
    const { suyos, otros } = sinClases(curso, vivas, hoy);
    const sin = [...suyos, ...otros];
    const movidas = corre && [...repartir(curso, vivas).duenas].filter(([, { id }]) => nuevas.has(id));
    if (!corre || !movidas?.length) {
      if (ultima === ultimaDe(vivas)) return;
      await guardarRegla(manager, sesion.idPersona, curso, { ...curso, sin, fin: ultima });
      return;
    }
    const primera = movidas.map(([dia]) => dia).sort()[0];
    const enteras = cambian.length === vivas.length;
    const inicio = curso.inicio && sumarDias(curso.inicio, enteras ? corre.dias : 0);
    const movido = curso.fin && sumarDias(curso.fin, corre.dias);
    const tope = inicio && sumarDias(inicio, MAXIMO_DIAS);
    const fin = movido && tope && movido > tope ? tope : movido;
    await guardarRegla(manager, sesion.idPersona, curso, {
      ...curso,
      turnos: curso.turnos.map((turno) => ({
        dia: correrDia(turno.dia, corre.dias),
        ...correrHoras(turno, corre),
      })),
      inicio,
      fin: curso.tras !== null || !fin || fin < ultima ? ultima : fin,
      sin: [...sin, ...sin.filter((fecha) => fecha >= primera).map((fecha) => sumarDias(fecha, corre.dias))],
      base: sumarDias(primera, corre.dias),
    });
  }
}

/** Un día con otras horas que no caben en la jornada se queda con las suyas. */
function correrHoras({ desde, hasta }: { desde: string; hasta: string }, corre: Corrimiento) {
  const [inicio, fin] = [aMinutos(desde) + corre.inicio, aMinutos(hasta) + corre.fin];
  return inicio >= 0 && fin > inicio && fin < 24 * 60 ? { desde: aHora(inicio), hasta: aHora(fin) } : { desde, hasta };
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
  const suya = suDia(una);
  return {
    ...una,
    ...{ fecha: sumarDias(una.fecha, corre.dias), desde: aHora(inicio), hasta: aHora(fin), modalidad },
    idTutor: cambios.id_tutor === undefined ? una.idTutor : cambios.id_tutor,
    idAula: modalidad === 'Online' ? null : idAula,
    fechaRegla: sola ? (seMueve ? suya : una.fechaRegla) : una.fechaRegla && sumarDias(una.fechaRegla, corre.dias),
  };
}

const ladoDe = ({ id, idTutor, fecha, desde, hasta }: SesionFila) => ({
  ...{ id, tutor: idTutor },
  ...{ inicio: `${fecha}T${desde}`, fin: `${fecha}T${hasta}` },
});
const ocupaDistinto = (a: SesionFila, b: SesionFila) =>
  a.fecha !== b.fecha || a.desde !== b.desde || a.hasta !== b.hasta || a.idTutor !== b.idTutor || a.idAula !== b.idAula;
const distinta = (a: SesionFila, b: SesionFila) => ocupaDistinto(a, b) || a.modalidad !== b.modalidad;

function porQueNo({ viva, estado, empezo, anotada, pagada }: SesionFila): string {
  if (!viva) return 'Esta clase está cancelada.';
  if (pagada) return 'Esta clase ya está en un pago al tutor: no se cambia.';
  if (anotada) return 'Esta clase ya tiene asistencia: no se cambia.';
  if (estado === 'Dictada') return 'Esta clase ya se dio: no se cambia.';
  if (empezo) return 'Esta clase ya empezó: solo se cambian las que faltan.';
  return 'Solo se cambia una clase programada.';
}
