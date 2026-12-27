import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { Cuerpo } from '../../registros/dominio/cuerpo';
import {
  demasiadas,
  leerHorario,
  leerRepeticion,
  MAXIMO_SESIONES,
  pasaDelAnio,
  reglaDe,
} from '../../registros/dominio/repeticion';
import { clasesDe, Sesion } from '../../registros/dominio/sesiones';
import { noEncontrado, regla as incumple, versionVieja } from '../agenda.errores';
import { AHORA } from '../servicios/citas.lectura';
import { MotorAgendaService } from '../servicios/motor-agenda.service';
import { PedidoService } from '../servicios/pedido.service';
import type { Db, SesionAgenda } from '../servicios/sesion-agenda.service';
import { ChoquesDeCursoService } from './choques-de-curso';
import { CursoRegla, guardarRegla, leerCurso } from './curso-regla';
import {
  cancelarSesiones,
  crearSesiones,
  guardarSesiones,
  leerSesiones,
  seCambia,
  SesionFila,
  SesionNueva,
} from './sesiones.repository';

interface Plan {
  curso: CursoRegla;
  regla: CursoRegla;
  crear: SesionNueva[];
  cambiar: SesionFila[];
  cancelar: SesionFila[];
  conservadas: number;
}

const POR_LA_REPETICION = 'Cambió la repetición del curso';
/** El día de la regla al que responde una clase, aunque se haya movido sola. */
const suDia = ({ fechaRegla, fecha }: SesionFila) => fechaRegla ?? fecha;

/** Cambiar los días de un curso, alargarlo o acortarlo. Lo que ya pasó, o ya se anotó o pagó, queda igual. */
@Injectable()
export class RepetirCursoService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly motor: MotorAgendaService,
    private readonly pedidos: PedidoService,
    private readonly choques: ChoquesDeCursoService,
  ) {}

  async revisar(sesion: SesionAgenda, idCurso: string, datos: unknown) {
    const db = this.dataSource;
    const [{ ahora }] = (await db.query(`SELECT to_char(${AHORA}, 'YYYY-MM-DD"T"HH24:MI:SS') AS ahora`)) as Array<{
      ahora: string;
    }>;
    const plan = await this.planear(db, ahora, idCurso, datos, false);
    const { choques, avisos } = await this.revisarPlan(db, sesion, ahora, plan);
    return { ...this.cuentas(plan), total: plan.crear.length + plan.cambiar.length, choques, avisos };
  }

  repetir(sesion: SesionAgenda, idCurso: string, datos: unknown, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'curso.repetir', solicitud, { idCurso, datos }, async ({ manager, ahora }) => {
      const plan = await this.planear(manager, ahora, idCurso, datos, true);
      this.choques.exigir(await this.revisarPlan(manager, sesion, ahora, plan));
      const { curso, regla, crear, cambiar, cancelar } = plan;
      await cancelarSesiones(
        manager,
        sesion.idPersona,
        cancelar.map(({ id }) => id),
        POR_LA_REPETICION,
      );
      await guardarSesiones(manager, sesion.idPersona, cambiar);
      await crearSesiones(manager, sesion.idPersona, curso.id, crear);
      await guardarRegla(manager, sesion.idPersona, curso, regla);
      return { ...this.cuentas(plan), version_curso: (await leerCurso(manager, curso.id))?.version };
    });
  }

  private cuentas({ crear, cambiar, cancelar, conservadas }: Plan) {
    return { creadas: crear.length, cambiadas: cambiar.length, canceladas: cancelar.length, conservadas };
  }

  private async revisarPlan(db: Db, sesion: SesionAgenda, ahora: string, { curso, crear, cambiar, cancelar }: Plan) {
    if (crear.length) {
      const [{ idTutor, idAula }] = crear;
      await this.pedidos.referencias(db, sesion, { tutores: idTutor ? [idTutor] : [], aula: idAula ?? undefined });
    }
    const dejan = [...cambiar, ...cancelar].map(({ id }) => id);
    return this.choques.revisar(db, sesion, ahora, curso.id, [...cambiar, ...crear], dejan);
  }

  private async planear(db: Db, ahora: string, idCurso: string, datos: unknown, bloquear: boolean): Promise<Plan> {
    const cuerpo = Cuerpo.de(datos);
    const curso = /^[1-9]\d{0,17}$/.test(idCurso) ? await leerCurso(db, idCurso, bloquear) : undefined;
    if (!curso) throw noEncontrado('Ese curso ya no está disponible.');
    const version =
      cuerpo.entero('version', 1, 1e9) ?? cuerpo.falta('version', 'Falta la versión del curso que estabas viendo.');
    const sesiones = await leerSesiones(db, curso.id, bloquear);
    const { id: id_curso_version, version: version_curso } = curso;
    if (version !== version_curso) throw versionVieja({ id_curso_version, version_curso });

    const turnos = leerHorario(cuerpo);
    const repeticion =
      leerRepeticion(cuerpo) ?? cuerpo.falta('repeticion', 'Elige cada cuánto se repite y cuándo termina.');
    const vivas = sesiones.filter(({ viva }) => viva);
    const fijas = vivas.filter((una) => !seCambia(una));
    const hoy = ahora.slice(0, 10);
    const inicio = curso.inicio ?? vivas[0]?.fecha ?? hoy;
    if (repeticion.fin && repeticion.fin < hoy) {
      throw incumple('REGLA_NO_CUMPLIDA', repeticion.campoFin, 'El curso no puede terminar antes de hoy.');
    }
    const sin = cuerpo.lleva('sin_clases') ? cuerpo.fechas('sin_clases', 300) : curso.sin;
    const pedida = { ...reglaDe(cuerpo, inicio, turnos, repeticion, sin), base: curso.base };
    const faltan = pedida.tras === null ? null : pedida.tras - fijas.length;
    if (faltan !== null && faltan < 0) {
      const mensaje = `De este curso ya hay ${fijas.length} clases dadas o anotadas.`;
      throw incumple('REGLA_NO_CUMPLIDA', 'repeticion.termina.tras', mensaje);
    }

    const ocupados = new Set(fijas.map(suDia));
    const esperadas = clasesDe(
      { ...pedida, tras: faltan },
      inicio > hoy ? inicio : hoy,
      ({ fecha, desde }) => `${fecha}T${desde}:00` <= ahora || ocupados.has(fecha),
    );
    if (faltan !== null && esperadas.length < faltan) throw pasaDelAnio(cuerpo);
    if (!esperadas.length && !fijas.length) {
      throw incumple('REGLA_NO_CUMPLIDA', 'horario', 'Entre esas fechas no cae ninguno de los días elegidos.');
    }
    if (fijas.length + esperadas.length > MAXIMO_SESIONES) throw demasiadas(cuerpo, repeticion.campoFin);

    const partes = this.comparar(esperadas, vivas.filter(seCambia), this.molde(vivas, sesiones));
    const ultima = [...fijas, ...esperadas]
      .map(({ fecha }) => fecha)
      .sort()
      .pop() as string;
    const { cadaSemanas, tras } = pedida;
    return { curso, regla: { ...curso, turnos, cadaSemanas, tras, sin, fin: repeticion.fin ?? ultima }, ...partes };
  }

  /** Lo que ya está donde toca se conserva; lo del mismo día a otra hora se cambia; el resto se cancela. */
  private comparar(
    esperadas: Sesion[],
    libres: SesionFila[],
    molde: Pick<SesionNueva, 'idTutor' | 'idAula' | 'modalidad'>,
  ) {
    const quedan = new Set(libres);
    const tomar = (cual: (una: SesionFila) => boolean) => {
      const una = libres.find((candidata) => quedan.has(candidata) && cual(candidata));
      if (una) quedan.delete(una);
      return una;
    };
    const cambiar: SesionFila[] = [];
    const sinClase = esperadas.filter((esperada) => {
      const suya = tomar((una) => suDia(una) === esperada.fecha);
      if (suya && !suya.fechaRegla && distintaHora(suya, esperada)) cambiar.push({ ...suya, ...esperada });
      return !suya;
    });
    const crear = sinClase.flatMap((esperada): SesionNueva[] => {
      // Una clase movida que ya no responde a su día, pero cae justo en uno de los nuevos.
      const coincide = tomar(({ fecha }) => fecha === esperada.fecha);
      if (!coincide) return [{ ...molde, ...esperada }];
      cambiar.push({ ...coincide, ...esperada, fechaRegla: null });
      return [];
    });
    const cancelar = [...quedan];
    return { crear, cambiar, cancelar, conservadas: libres.length - cambiar.length - cancelar.length };
  }

  /** Las clases nuevas van con el tutor, el aula y la modalidad con que venía el curso. */
  private molde(vivas: SesionFila[], todas: SesionFila[]): Pick<SesionNueva, 'idTutor' | 'idAula' | 'modalidad'> {
    const deLaRegla = vivas.filter(({ fechaRegla }) => !fechaRegla);
    const lista = [deLaRegla, vivas, todas].find(({ length }) => length) ?? [];
    const { idTutor = null, idAula = null, modalidad = 'Presencial' } = lista[lista.length - 1] ?? {};
    return { idTutor, idAula, modalidad };
  }
}

const distintaHora = (una: Sesion, otra: Sesion) => una.desde !== otra.desde || una.hasta !== otra.hasta;
