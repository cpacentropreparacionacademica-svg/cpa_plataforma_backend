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
import { clasesDe, turnoDe } from '../../registros/dominio/sesiones';
import { noEncontrado, regla as incumple, versionVieja } from '../agenda.errores';
import { AHORA } from '../servicios/citas.lectura';
import { AvisosTutorService, esNueva } from '../servicios/avisos-tutor.service';
import { MotorAgendaService } from '../servicios/motor-agenda.service';
import { PedidoService } from '../servicios/pedido.service';
import type { Db, SesionAgenda } from '../servicios/sesion-agenda.service';
import { ChoquesDeCursoService } from './choques-de-curso';
import { CursoRegla, guardarRegla, leerCurso } from './curso-regla';
import { repartir, sigueLaHora, sinClases, ultimaDe } from './reparto';
import {
  cancelarSesiones,
  crearSesiones,
  guardarSesiones,
  ladoDe,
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
  /** Las del curso, como estaban. */
  previas: Map<string, SesionFila>;
  cancelar: SesionFila[];
  conservadas: number;
  /** Las clases del curso que siguen donde estaban. */
  quietas: SesionFila[];
}

const POR_LA_REPETICION = 'Cambió la repetición del curso';

/** Cambiar los días de un curso, alargarlo o acortarlo. Lo que ya pasó, o ya se anotó o pagó, queda igual. */
@Injectable()
export class RepetirCursoService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly motor: MotorAgendaService,
    private readonly pedidos: PedidoService,
    private readonly choques: ChoquesDeCursoService,
    private readonly avisos: AvisosTutorService,
  ) {}

  async revisar(sesion: SesionAgenda, idCurso: string, datos: unknown) {
    const db = this.dataSource;
    const [{ ahora }] = (await db.query(`SELECT to_char(${AHORA}, 'YYYY-MM-DD"T"HH24:MI:SS') AS ahora`)) as Array<{
      ahora: string;
    }>;
    const plan = await this.planear(db, ahora, idCurso, datos, false);
    const { choques, avisos } = await this.revisarPlan(db, sesion, ahora, plan);
    const de = (sesiones: Array<{ fecha: string }>) => sesiones.map(({ fecha }) => fecha).sort();
    const fechas = { creadas: de(plan.crear), cambiadas: de(plan.cambiar), canceladas: de(plan.cancelar) };
    return { ...this.cuentas(plan), total: plan.crear.length + plan.cambiar.length, fechas, choques, avisos };
  }

  repetir(sesion: SesionAgenda, idCurso: string, datos: unknown, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'curso.repetir', solicitud, { idCurso, datos }, async (turno) => {
      const { manager, ahora } = turno;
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
      const nuevas = await crearSesiones(manager, sesion.idPersona, curso.id, crear);
      await guardarRegla(manager, sesion.idPersona, curso, regla);
      // A quien le quedan clases nuevas se le dice que cambiaron los días; a los demás, que se cancelaron.
      const sigue = ({ idTutor }: SesionFila) => crear.some((nueva) => nueva.idTutor === idTutor);
      const salen = { SESION: cancelar.filter((una) => !sigue(una)).map(ladoDe) };
      await this.avisos.avisarCancelacion(turno, salen);
      await this.avisos.avisarCancelacion(turno, { SESION: cancelar.filter(sigue).map(ladoDe) }, 'OTROS_DIAS');
      // A quien ya se le dijo que mire los días nuevos no se le cuenta otra vez.
      const avisado = new Set(cancelar.filter(sigue).map(({ idTutor }) => idTutor));
      const movidas = cambiar.map((una) => ({
        antes: ladoDe(plan.previas.get(una.id) as SesionFila),
        despues: ladoDe(una),
      }));
      await this.avisos.avisar(
        turno,
        'SESION',
        [...movidas, ...nuevas.map(esNueva)].filter(({ despues }) => !avisado.has(despues.tutor)),
      );
      return { ...this.cuentas(plan), version_curso: (await leerCurso(manager, curso.id))?.version };
    });
  }

  private cuentas({ crear, cambiar, cancelar, conservadas }: Plan) {
    return { creadas: crear.length, cambiadas: cambiar.length, canceladas: cancelar.length, conservadas };
  }

  private async revisarPlan(db: Db, sesion: SesionAgenda, ahora: string, plan: Plan) {
    const { curso, crear, cambiar, cancelar, quietas } = plan;
    if (crear.length) {
      const [{ idTutor, idAula }] = crear;
      await this.pedidos.referencias(db, sesion, { tutores: idTutor ? [idTutor] : [], aula: idAula ?? undefined });
    }
    const dejan = [...cambiar, ...cancelar].map(({ id }) => id);
    return this.choques.revisar(db, sesion, ahora, curso.id, [...cambiar, ...crear], dejan, quietas);
  }

  private async planear(db: Db, ahora: string, idCurso: string, datos: unknown, bloquear: boolean): Promise<Plan> {
    const cuerpo = Cuerpo.de(datos);
    const curso = /^[1-9]\d{0,17}$/.test(idCurso) ? await leerCurso(db, idCurso, bloquear) : undefined;
    if (!curso?.activo) throw noEncontrado('Ese curso ya no está disponible.');
    const version =
      cuerpo.entero('version', 1, 1e9) ?? cuerpo.falta('version', 'Falta la versión del curso que estabas viendo.');
    const sesiones = await leerSesiones(db, curso.id, bloquear);
    const { id: id_curso_version, version: version_curso } = curso;
    if (version !== version_curso) throw versionVieja({ id_curso_version, version_curso });

    const turnos = leerHorario(cuerpo);
    const repeticion =
      leerRepeticion(cuerpo) ?? cuerpo.falta('repeticion', 'Elige cada cuánto se repite y cuándo termina.');
    const vivas = sesiones.filter(({ viva }) => viva);
    const hoy = ahora.slice(0, 10);
    const inicio = curso.inicio ?? vivas[0]?.fecha ?? hoy;
    // Reenviar la misma fecha de fin vale siempre, aunque el curso ya haya terminado.
    const mismoFin = repeticion.fin !== null && repeticion.fin === curso.fin;
    if (repeticion.fin && repeticion.fin < hoy && !mismoFin) {
      throw incumple('REGLA_NO_CUMPLIDA', repeticion.campoFin, 'El curso no puede terminar antes de hoy.');
    }
    const { suyos, otros } = sinClases(curso, vivas, hoy);
    const sin = [...new Set([...(cuerpo.lleva('sin_clases') ? cuerpo.fechas('sin_clases', 300) : suyos), ...otros])];
    const base = curso.turnos.length ? curso.base : inicio > hoy ? inicio : hoy;
    const { cadaSemanas, tras } = repeticion;
    const pedida = mismoFin
      ? { turnos, cadaSemanas, tras, sin, base, fin: curso.fin as string }
      : { ...reglaDe(cuerpo, inicio, turnos, repeticion, sin), base };

    const { duenas, sueltas } = repartir(curso, vivas);
    const propias = [...duenas].filter(
      ([dia, una]) =>
        seCambia(una) && turnoDe(pedida, dia) && !sin.includes(dia) && (tras !== null || una.fecha <= pedida.fin),
    );
    const fijas = [...sueltas, ...[...duenas.values()].filter((una) => !seCambia(una))];
    const faltan = tras === null ? null : tras - fijas.length;
    if (faltan !== null && faltan < 0) {
      const mensaje = `De este curso ya hay ${fijas.length} clases dadas, anotadas o puestas aparte.`;
      throw incumple('REGLA_NO_CUMPLIDA', 'repeticion.termina.tras', mensaje);
    }

    // No se crea donde el curso ya tiene clase, ni en el día de una que se movió.
    const tomados = new Set([
      ...[...fijas, ...propias.map(([, una]) => una)].map(({ fecha }) => fecha),
      ...[...duenas].filter(([, una]) => !seCambia(una)).map(([dia]) => dia),
      ...propias.map(([dia]) => dia),
    ]);
    const nuevas = clasesDe(
      { ...pedida, tras: null },
      base && base > hoy ? base : hoy,
      ({ fecha, desde }) => `${fecha}T${desde}:00` <= ahora || tomados.has(fecha),
    );
    const lista = [
      ...propias.map(([dia, una]) => ({ dia, una, nueva: null })),
      ...nuevas.map((nueva) => ({ dia: nueva.fecha, una: null, nueva })),
    ]
      .sort((a, b) => a.dia.localeCompare(b.dia))
      .slice(0, faltan ?? undefined);
    if (faltan !== null && lista.length < faltan) throw pasaDelAnio(cuerpo);
    if (!lista.length && !fijas.length && (vivas.length || !mismoFin)) {
      throw incumple('REGLA_NO_CUMPLIDA', 'horario', 'Entre esas fechas no cae ninguno de los días elegidos.');
    }
    const porCrear = lista.flatMap(({ nueva }) => nueva ?? []);
    if (porCrear.length && fijas.length + lista.length > MAXIMO_SESIONES) throw demasiadas(cuerpo, repeticion.campoFin);

    const siguen = lista.flatMap(({ dia, una }) => (una ? [{ dia, una }] : []));
    const cambiar = siguen.flatMap(({ dia, una }): SesionFila[] => {
      const turno = turnoDe(pedida, dia);
      if (!turno || !sigueLaHora(curso, una) || (turno.desde === una.desde && turno.hasta === una.hasta)) return [];
      // La de hoy a una hora que ya pasó se queda como estaba.
      return `${una.fecha}T${turno.desde}:00` <= ahora ? [] : [{ ...una, desde: turno.desde, hasta: turno.hasta }];
    });
    const sobran = new Set([...duenas.values()].filter((una) => seCambia(una) && !siguen.some((s) => s.una === una)));
    const molde = this.molde(vivas, sesiones);
    const crear = porCrear.flatMap((nueva): SesionNueva[] => {
      // Una que ya no responde a su día, pero cae justo en uno de los nuevos.
      const coincide = [...sobran].find(({ fecha }) => fecha === nueva.fecha);
      if (!coincide) return [{ ...molde, ...nueva }];
      sobran.delete(coincide);
      cambiar.push({ ...coincide, ...nueva, fechaRegla: null });
      return [];
    });
    const cancelar = [...sobran];
    const tocadas = new Set([...cambiar, ...cancelar].map(({ id }) => id));
    const quietas = vivas.filter(({ id }) => !tocadas.has(id));
    // Con fecha, termina ese día aunque quede alguna puesta a mano después; tras N, en la última.
    const fin = repeticion.fin ?? ultimaDe([...quietas, ...cambiar, ...crear]) ?? curso.fin;
    return {
      previas: new Map(vivas.map((una) => [una.id, una])),
      ...{ curso, crear, cambiar, cancelar, quietas, conservadas: quietas.filter(seCambia).length },
      regla: { ...curso, turnos, cadaSemanas, tras, sin, base, fin },
    };
  }

  /** Las clases nuevas van con el tutor, el aula y la modalidad con que venía el curso. */
  private molde(vivas: SesionFila[], todas: SesionFila[]): Pick<SesionNueva, 'idTutor' | 'idAula' | 'modalidad'> {
    const deLaRegla = vivas.filter(({ fechaRegla }) => !fechaRegla);
    const lista = [deLaRegla, vivas, todas].find(({ length }) => length) ?? [];
    const { idTutor = null, idAula = null, modalidad = 'Presencial' } = lista[lista.length - 1] ?? {};
    return { idTutor, idAula, modalidad };
  }
}
