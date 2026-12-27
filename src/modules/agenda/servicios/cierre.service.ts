import { Injectable } from '@nestjs/common';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { noEncontrado, regla, sinTransicion } from '../agenda.errores';
import { aCentavos, aImporte } from '../dominio/dinero';
import type {
  AlumnoCierreDto,
  BorradorCierreDto,
  CerrarAgendaDto,
  CorregirAgendaDto,
  RegistrarDictadaDto,
} from '../dto/dictado.dto';
import { OrigenCobro, UnionCobro } from '../union-cobro';
import { CitaFila, CitasRepository } from './citas.repository';
import { DictadoService, EnLugar } from './dictado.service';
import { conSegundos, HoraFinService } from './hora-fin.service';
import { MotorAgendaService, Turno } from './motor-agenda.service';
import { RebajasService } from './rebajas.service';
import { ReglasService } from './reglas.service';
import type { SesionAgenda } from './sesion-agenda.service';

const EN_BLANCO = {
  ...{ falta: false, efectivo: '0.00', qr: '0.00', referencia_qr: null, qr_total: null, minutos_paquete: 0 },
  ...{ saldo_a_favor: '0.00', debe: '0.00', queda_a_favor: '0.00' },
};
const ABIERTAS: Array<'EN_CURSO' | 'OBSERVADA'> = ['EN_CURSO', 'OBSERVADA'];
const nadieVino = (alumnos: AlumnoCierreDto[]) => alumnos.every(({ falta: falto }) => falto);

/** Cerrar una clase, corregir una observada y registrar una que ya se dictó. */
@Injectable()
export class CierreService {
  constructor(
    private readonly motor: MotorAgendaService,
    private readonly repositorio: CitasRepository,
    private readonly dictado: DictadoService,
    private readonly union: UnionCobro,
    private readonly reglas: ReglasService,
    private readonly horas: HoraFinService,
    private readonly rebajas: RebajasService,
  ) {}

  /**
   * Anota la hora en que se tocó terminar: será la de fin aunque el envío llegue más tarde por
   * falta de señal o el cierre se abra otra vez. No cambia el estado ni la versión de la cita.
   */
  abrir(sesion: SesionAgenda, id: string, solicitud: SolicitudIdempotente) {
    return this.motor.ejecutar(sesion, 'abrir-cierre', solicitud, { id }, async (turno) => {
      const { manager } = turno;
      const cita = await this.abierta(turno, id);
      const vista = await this.motor.vista(turno, id);
      const previo = await this.ultimo(turno, id, cita.estado === 'EN_CURSO' ? 'borrador' : 'enviado');
      const inicio = vista.hora_inicio_real;
      // Una falta o una cancelación observada no tuvo clase: no hay hora de fin que anotar.
      const abierta = !vista.hora_fin_real && inicio ? await this.horas.alAbrir(turno, id, inicio) : null;
      const horaFin = vista.hora_fin_real ?? abierta?.fin ?? turno.ahora;
      const [{ id_cierre }] = (await manager.query(
        `INSERT INTO servicios_educativos.cita_cierre (id_cita, id_usuario, hora_fin, borrador)
         VALUES ($1, $2, $3, $4) RETURNING id_cierre::text`,
        [id, sesion.idPersona, horaFin, previo && JSON.stringify(previo)],
      )) as Array<{ id_cierre: string }>;
      return {
        id_cierre,
        version: cita.version,
        hora_inicio_real: vista.hora_inicio_real,
        hora_fin_real: horaFin,
        propone_fin_programado: abierta?.programado ?? false,
        observacion: vista.declaracion?.observacion ?? vista.observacion,
        alumnos: vista.alumnos.map((alumno) => ({
          ...EN_BLANCO,
          ...(inicio ? {} : { falta: true, debe: alumno.cargo ?? '0.00' }),
          ...alumno,
          ...conRechazo(
            previo?.find(({ id: idAlumno }) => idAlumno === alumno.id),
            cita.estado === 'EN_CURSO' ? null : alumno.total_acordado,
          ),
        })),
      };
    });
  }

  /** Lo que se lleva escrito, para seguir en otro aparato. Solo lo ve quien lo guardó. */
  guardarBorrador(sesion: SesionAgenda, id: string, cuerpo: BorradorCierreDto, solicitud: SolicitudIdempotente) {
    return this.motor.ejecutar(sesion, 'borrador-cierre', solicitud, { id, ...cuerpo }, async (turno) => {
      const cita = await this.abierta(turno, id);
      this.dictado.exigirAlumnos({ ...cita, numero: null }, sinReferencia(cuerpo.alumnos));
      await this.horas.exigirCierre(turno, id, cuerpo.id_cierre);
      await turno.manager.query(`UPDATE servicios_educativos.cita_cierre SET borrador = $2 WHERE id_cierre = $1`, [
        cuerpo.id_cierre,
        JSON.stringify(cuerpo.alumnos),
      ]);
      return { id_cierre: cuerpo.id_cierre, alumnos: cuerpo.alumnos };
    });
  }

  cerrar(sesion: SesionAgenda, id: string, cuerpo: EnLugar<CerrarAgendaDto>, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'cerrar', solicitud, { id, ...cuerpo }, async (turno) => {
      const { manager } = turno;
      const mensaje = 'Solo se cierra una clase en curso.';
      const cita = await this.motor.tomar(turno, id, cuerpo.version, ['EN_CURSO'], mensaje);
      this.dictado.exigirAlumnos(cita, cuerpo.alumnos);
      const [{ inicio }] = (await manager.query(
        `SELECT to_char(hora_llegada, 'YYYY-MM-DD"T"HH24:MI:SS') AS inicio FROM servicios_educativos.clase_por_hora WHERE id_clase = $1`,
        [cita.id_clase],
      )) as Array<{ inicio: string }>;
      const { fin, sinConfirmar, correccion, tarde } = await this.horas.alCerrar(turno, id, inicio, cuerpo);
      await this.dictado.exigirPeriodoAbierto(turno, inicio.slice(0, 10));
      if (nadieVino(cuerpo.alumnos)) {
        this.dictado.exigirEspera(turno.ahora, cita, await this.reglas.vigente(manager, inicio.slice(0, 10)));
        await this.asistencia(turno, id, cuerpo.alumnos);
        await this.dictado.dejarSinClase(turno, cita, fin, cuerpo.motivo_en_lugar);
        if (cuerpo.motivo_en_lugar && tarde) await this.dictado.marcarAtraso(turno, id, cuerpo.motivo_en_lugar);
        return this.declarar(turno, id, fin, cuerpo, 'FALTA');
      }
      await manager.query(`SELECT set_config('cpa.agenda_motor', 'si', true)`);
      await manager.query(
        `UPDATE servicios_educativos.clase_por_hora
            SET hora_salida = $2, estado_operativo = 'CERRADA', id_usuario_modificacion = $3 WHERE id_clase = $1`,
        [cita.id_clase, fin, sesion.idPersona],
      );
      await manager.query(`SELECT set_config('cpa.agenda_motor', '', true)`);
      await this.asistencia(turno, id, cuerpo.alumnos);
      await this.rebajas.alCerrar(turno, cita, cuerpo.alumnos);
      await manager.query(
        `UPDATE servicios_educativos.cita
            SET estado = 'POR_CONFIRMAR', fin_sin_confirmar = $2, cerrada_por = $3, cerrada_motivo = $4, id_usuario_modificacion = $3,
                fin_anotado = $5, fin_correccion_motivo = $6
          WHERE id_cita = $1`,
        [id, sinConfirmar, sesion.idPersona, cuerpo.motivo_en_lugar ?? null, correccion?.anotada, correccion?.motivo],
      );
      if (cuerpo.motivo_en_lugar && tarde) await this.dictado.marcarAtraso(turno, id, cuerpo.motivo_en_lugar);
      return this.declarar(turno, id, fin, cuerpo);
    });
  }

  /**
   * Reenvía lo declarado de una clase observada y, si hace falta, su hora de fin. Una cancelación
   * tardía también se corrige aquí: su cita sigue cancelada y solo cambia lo declarado.
   */
  corregir(sesion: SesionAgenda, id: string, cuerpo: EnLugar<CorregirAgendaDto>, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'corregir', solicitud, { id, ...cuerpo }, async (turno) => {
      const mensaje = 'Solo se corrige una clase observada.';
      const cita = await this.motor.tomar(turno, id, cuerpo.version, ['OBSERVADA', 'CANCELADA'], mensaje);
      const vista = await this.motor.vista(turno, id);
      // La que nunca se declaró pudo quedar en un mes ya cerrado: su asiento irá con otra fecha contable.
      if ((await this.union.leer(turno.manager, [id])).has(id)) {
        await this.dictado.exigirPeriodoAbierto(turno, (vista.hora_inicio_real ?? cita.inicio).slice(0, 10));
      }
      const cancelada = cita.estado === 'CANCELADA';
      if (cancelada && !(await this.cargoObservado(turno, id))) throw sinTransicion(mensaje);
      this.dictado.exigirAlumnos(cita, cuerpo.alumnos);
      const real = { inicio: vista.hora_inicio_real, fin: vista.hora_fin_real };
      const corregida = await this.horas.alCorregir(turno, cita.id_clase, real, cuerpo);
      const fin = corregida?.fin ?? vista.hora_fin_real ?? cita.fin;
      if (cancelada) return this.declarar(turno, id, fin, cuerpo, 'CANCELACION_TARDIA');
      await this.asistencia(turno, id, cuerpo.alumnos);
      if (nadieVino(cuerpo.alumnos)) {
        await this.dictado.dejarSinClase(turno, cita, fin, cuerpo.motivo_en_lugar);
        return this.declarar(turno, id, fin, cuerpo, 'FALTA');
      }
      await this.rebajas.alCerrar(turno, cita, cuerpo.alumnos);
      await turno.manager.query(
        `UPDATE servicios_educativos.cita
            SET estado = 'POR_CONFIRMAR', cerrada_por = $2, cerrada_motivo = $3, id_usuario_modificacion = $2,
                fin_anotado = COALESCE(fin_anotado, $4), fin_correccion_motivo = COALESCE($5, fin_correccion_motivo)
          WHERE id_cita = $1`,
        [id, sesion.idPersona, cuerpo.motivo_en_lugar ?? null, corregida?.anotada, corregida?.motivo],
      );
      return this.declarar(turno, id, fin, cuerpo);
    });
  }

  /** Coordinación registra una clase que se dictó y nadie inició, con sus horas reales. */
  registrarDictada(sesion: SesionAgenda, id: string, cuerpo: RegistrarDictadaDto, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'registrar-dictada', solicitud, { id, ...cuerpo }, async (turno) => {
      const { manager, ahora } = turno;
      const mensaje = 'Solo se registra una clase programada que nadie inició.';
      const cita = await this.motor.tomar(turno, id, cuerpo.version, ['PROGRAMADA'], mensaje);
      if (ahora < cita.fin) throw sinTransicion('Esta clase todavía no termina. Iníciala en lugar del tutor.');
      this.dictado.exigirAlumnos(cita, cuerpo.alumnos);
      if (nadieVino(cuerpo.alumnos)) {
        throw regla('REGLA_NO_CUMPLIDA', 'alumnos', 'Si faltaron todos, regístralo con «Nadie vino».');
      }
      const desde = conSegundos(cuerpo.hora_inicio_real);
      const hasta = conSegundos(cuerpo.hora_fin_real);
      const fecha = cita.inicio.slice(0, 10);
      if (desde.slice(0, 10) !== fecha || desde >= ahora) {
        throw regla('HORA_REAL_INVALIDA', 'hora_inicio_real', 'La hora real de inicio debe ser del día de la clase.');
      }
      this.horas.exigirFin(turno, await this.horas.limite(turno, desde), desde, hasta, 'hora_fin_real');
      await this.dictado.exigirPeriodoAbierto(turno, fecha);
      const idClase = await this.dictado.crearClase(turno, cita, desde, hasta);
      await this.asistencia(turno, id, cuerpo.alumnos);
      await this.rebajas.alCerrar(turno, cita, cuerpo.alumnos);
      await manager.query(
        `UPDATE servicios_educativos.cita
            SET estado = 'POR_CONFIRMAR', id_clase = $2, numero = COALESCE(numero, infraestructura.fn_siguiente_numero('CL', inicio::date)),
                iniciada_por = $3, iniciada_motivo = $4, cerrada_por = $3, cerrada_motivo = $4, id_usuario_modificacion = $3
          WHERE id_cita = $1`,
        [id, idClase, sesion.idPersona, cuerpo.motivo_en_lugar],
      );
      await this.dictado.marcarAtraso(turno, id, cuerpo.motivo_en_lugar);
      return this.declarar(turno, id, hasta, cuerpo);
    });
  }

  private async abierta(turno: Turno, id: string): Promise<CitaFila> {
    const { manager, sesion } = turno;
    const cita = await this.repositorio.una(manager, sesion, id);
    if (!cita) throw noEncontrado();
    const abierta = ABIERTAS.some((estado) => estado === cita.estado);
    if (!abierta && !(cita.estado === 'CANCELADA' && (await this.cargoObservado(turno, id)))) {
      throw sinTransicion('Solo se cierra una clase en curso.');
    }
    return cita;
  }

  private async cargoObservado({ manager }: Turno, id: string): Promise<boolean> {
    return (await this.union.leer(manager, [id])).get(id)?.observada ?? false;
  }

  /** Guarda lo enviado y registra la declaración en la misma transacción que el cierre. */
  private async declarar(
    turno: Turno,
    id: string,
    fin: string,
    cuerpo: { id_cierre?: string | null; alumnos: AlumnoCierreDto[]; motivo_en_lugar?: string },
    origen: OrigenCobro = 'CLASE',
  ) {
    const { manager, sesion } = turno;
    const { alumnos } = await this.motor.vista(turno, id);
    const acordado = new Map(alumnos.map((alumno) => [alumno.id, alumno.total_acordado]));
    const enviado = JSON.stringify(cuerpo.alumnos.map((a) => ({ ...a, total_acordado: acordado.get(a.id) })));
    await manager.query(
      cuerpo.id_cierre
        ? `UPDATE servicios_educativos.cita_cierre SET hora_fin = $2, enviado = $3, borrador = NULL, fecha_envio = now() WHERE id_cierre = $1`
        : `INSERT INTO servicios_educativos.cita_cierre (id_cita, hora_fin, enviado, fecha_envio, id_usuario)
           VALUES ($1, $2, $3, now(), $4)`,
      cuerpo.id_cierre ? [cuerpo.id_cierre, fin, enviado] : [id, fin, enviado, sesion.idPersona],
    );
    await this.union.registrar(manager, {
      origen,
      idCita: id,
      idPersona: sesion.idPersona,
      motivoEnLugar: cuerpo.motivo_en_lugar ?? null,
      alumnos: cuerpo.alumnos,
    });
    return this.motor.vista(turno, id);
  }

  private async asistencia({ manager, sesion }: Turno, id: string, alumnos: AlumnoCierreDto[]): Promise<void> {
    await manager.query(
      `UPDATE servicios_educativos.cita_estudiante e
          SET estado = CASE WHEN x.falta THEN 'FALTO' ELSE 'ASISTIO' END,
              cargo = CASE WHEN x.falta THEN e.precio_si_falta END, id_usuario_modificacion = $3
         FROM jsonb_to_recordset($2::jsonb) AS x(id bigint, falta boolean)
        WHERE e.id_cita = $1 AND e.id_estudiante = x.id`,
      [id, JSON.stringify(alumnos), sesion.idPersona],
    );
  }

  private async ultimo({ manager, sesion }: Turno, id: string, columna: 'borrador' | 'enviado') {
    const [fila] = (await manager.query(
      `SELECT ${columna} AS alumnos FROM servicios_educativos.cita_cierre
        WHERE id_cita = $1 AND ${columna} IS NOT NULL ${columna === 'borrador' ? 'AND id_usuario = $2' : 'AND $2::bigint > 0'}
        ORDER BY id_cierre DESC LIMIT 1`,
      [id, sesion.idPersona],
    )) as Array<{ alumnos: AlumnoCierreDto[] }>;
    return fila?.alumnos ?? null;
  }
}

/** Si administración rechazó parte de la rebaja, lo que se envió ya no suma: sale de lo que pagó de más o se debe. */
function conRechazo(enviado: AlumnoCierreDto | undefined, acordado: string | null): AlumnoCierreDto | undefined {
  if (!enviado?.total_acordado || enviado.falta || acordado === null) return enviado;
  const rechazado = aCentavos(acordado) - aCentavos(enviado.total_acordado);
  if (rechazado <= 0) return enviado;
  const cubre = Math.min(rechazado, aCentavos(enviado.queda_a_favor));
  return {
    ...enviado,
    total_acordado: acordado,
    queda_a_favor: aImporte(aCentavos(enviado.queda_a_favor) - cubre),
    debe: aImporte(aCentavos(enviado.debe) + rechazado - cubre),
  };
}

/** Un borrador puede estar a medias. */
const sinReferencia = (alumnos: AlumnoCierreDto[]) => alumnos.map((alumno) => ({ ...alumno, qr: undefined }));
