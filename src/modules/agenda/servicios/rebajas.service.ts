import { Injectable } from '@nestjs/common';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { conflicto, falta, regla } from '../agenda.errores';
import { aCentavos, aImporte } from '../dominio/dinero';
import type { AlumnoCierreDto } from '../dto/dictado.dto';
import type { DescuentoDto, ResolverRebajaDto } from '../dto/rebajas.dto';
import { UnionCobro } from '../union-cobro';
import { Rebaja, SIN_REBAJA } from './cita-plan';
import type { AlumnoFila, CitaFila } from './citas.repository';
import { MotorAgendaService, Turno } from './motor-agenda.service';
import type { SesionAgenda } from './sesion-agenda.service';

const AUTORIZAR = 'SERVICIOS_EDUCATIVOS.DESCUENTO.AUTORIZAR';
const COLUMNAS = Object.keys(SIN_REBAJA) as Array<keyof Rebaja>;

type Porque = Pick<DescuentoDto, 'motivo_rebaja' | 'detalle_rebaja' | 'motivo'>;

/**
 * El precio acordado con un alumno. Hay un solo lugar para la rebaja, `cita_estudiante`, y una
 * sola forma de escribirla: el total acordado reemplaza lo anterior, nunca se suma.
 *
 * Cuánto queda por autorizar lo calcula la base al guardar, con el límite vigente ese día.
 */
@Injectable()
export class RebajasService {
  constructor(
    private readonly motor: MotorAgendaService,
    private readonly union: UnionCobro,
  ) {}

  /** Antes de cerrar. Quien puede autorizar lo deja autorizado, salvo que la clase sea suya. */
  acordar(sesion: SesionAgenda, id: string, cuerpo: DescuentoDto, solicitud: SolicitudIdempotente) {
    return this.motor.ejecutar(sesion, 'descontar', solicitud, { id, ...cuerpo }, async (turno) => {
      const mensaje = 'La clase ya se cerró: primero debe observarse para cambiar su descuento.';
      const cita = await this.motor.tomar(turno, id, cuerpo.version, ['PROGRAMADA', 'EN_CURSO'], mensaje);
      const alumno = this.alumno(cita, cuerpo.id_estudiante);
      if ((cuerpo.total_acordado ?? null) === null && (cuerpo.monto ?? null) === null) {
        throw falta('total_acordado', 'Escribe el total acordado con el alumno.');
      }
      if ((cuerpo.total_acordado ?? null) !== null && (cuerpo.monto ?? null) !== null) {
        throw regla('REGLA_NO_CUMPLIDA', 'monto', 'Envía el total acordado o el descuento, no los dos.');
      }
      if (aCentavos(cuerpo.monto) > 0 && !cuerpo.motivo && !cuerpo.motivo_rebaja) {
        throw falta('motivo', 'Escribe el motivo del descuento.');
      }
      const autoriza = !sesion.soloLoMio && sesion.puede(AUTORIZAR) && sesion.idTutor !== cita.id_tutor;
      const rebaja = cuerpo.monto
        ? this.descuento(alumno, cuerpo.monto)
        : this.rebaja(alumno, cuerpo.total_acordado as string);
      await this.guardar(turno, cita, alumno, rebaja, cuerpo, autoriza);
      await this.tocar(turno, id);
      return this.motor.vista(turno, id);
    });
  }

  /** Lo acordado al cerrar o corregir. A quien faltó no se le rebaja el cargo. */
  async alCerrar(turno: Turno, cita: CitaFila, alumnos: AlumnoCierreDto[]): Promise<void> {
    for (const [index, declarado] of alumnos.entries()) {
      if (declarado.falta || (declarado.total_acordado ?? null) === null) continue;
      const alumno = this.alumno(cita, declarado.id);
      const rebaja = this.rebaja(alumno, declarado.total_acordado as string, index);
      await this.guardar(turno, cita, alumno, rebaja, declarado, false, index);
    }
  }

  /**
   * Aprobar o rechazar lo que pasa del límite. Si la clase ya se cerró cambia también lo
   * declarado: aprobado es descuento; rechazado, deuda del alumno.
   */
  resolver(sesion: SesionAgenda, id: string, cuerpo: ResolverRebajaDto, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'resolver-rebaja', solicitud, { id, ...cuerpo }, async (turno) => {
      const { manager } = turno;
      const { aprobar, id_estudiante: idEstudiante } = cuerpo;
      const mensaje = 'Esta clase ya no tiene una rebaja por autorizar.';
      const estados: Array<CitaFila['estado']> = ['PROGRAMADA', 'EN_CURSO', 'POR_CONFIRMAR', 'OBSERVADA'];
      const cita = await this.motor.tomar(turno, id, cuerpo.version, estados, mensaje);
      const alumno = this.alumno(cita, idEstudiante);
      const [{ pendiente }] = (await manager.query(
        `SELECT descuento_por_autorizar::text AS pendiente FROM servicios_educativos.cita_estudiante
          WHERE id_cita = $1 AND id_estudiante = $2`,
        [id, idEstudiante],
      )) as Array<{ pendiente: string }>;
      if (alumno.estado === 'FALTO' || aCentavos(pendiente) === 0) throw conflicto('SIN_REBAJA_POR_AUTORIZAR', mensaje);
      if (alumno.descuento_por === sesion.idPersona || cita.id_tutor === sesion.idTutor) {
        throw propia();
      }
      if (!aprobar && !cuerpo.motivo) throw falta('motivo', 'Escribe por qué no se acepta la rebaja.');
      const queda = aCentavos(alumno.descuento_monto) - (aprobar ? 0 : aCentavos(pendiente));
      await this.escribir(turno, id, idEstudiante, {
        ...alumno,
        ...(queda ? {} : SIN_REBAJA),
        descuento_monto: queda ? aImporte(queda) : null,
        descuento_autorizado: aImporte(queda),
        descuento_rechazado: aprobar ? null : pendiente,
        descuento_resuelto_por: sesion.idPersona,
        descuento_resuelto_motivo: cuerpo.motivo ?? null,
      });
      if (cita.estado === 'POR_CONFIRMAR' || cita.estado === 'OBSERVADA') {
        await this.union.resolverRebaja(manager, {
          ...{ idCita: id, idEstudiante, aprobada: aprobar },
          ...{ idPersona: sesion.idPersona, motivo: cuerpo.motivo ?? null },
        });
      }
      await this.tocar(turno, id);
      return this.motor.vista(turno, id);
    });
  }

  private alumno(cita: CitaFila, idEstudiante: string): AlumnoFila {
    const alumno = cita.alumnos.find((a) => a.id_estudiante === idEstudiante && a.estado !== 'RETIRADO');
    if (!alumno) throw regla('REFERENCIA_INEXISTENTE', 'id_estudiante', 'Ese alumno no está en la clase.');
    return alumno;
  }

  /** En centavos. */
  private rebaja({ precio }: AlumnoFila, acordado: string, index?: number): number {
    const rebaja = aCentavos(precio) - aCentavos(acordado);
    if (rebaja >= 0) return rebaja;
    const mensaje = `El total acordado no puede pasar del precio de lista, Bs ${precio}.`;
    throw regla('ACORDADO_MAYOR_AL_PRECIO', 'total_acordado', mensaje, index);
  }

  private descuento({ precio }: AlumnoFila, monto: string): number {
    if (aCentavos(monto) <= aCentavos(precio)) return aCentavos(monto);
    throw regla('DESCUENTO_MAYOR_AL_PRECIO', 'monto', `El descuento no puede pasar de Bs ${precio}.`);
  }

  private async guardar(
    turno: Turno,
    cita: CitaFila,
    alumno: AlumnoFila,
    rebaja: number,
    porque: Porque,
    autoriza: boolean,
    index?: number,
  ): Promise<void> {
    const { sesion } = turno;
    const igual = rebaja === aCentavos(alumno.descuento_monto);
    const explica = Boolean(porque.motivo_rebaja || porque.detalle_rebaja || porque.motivo);
    // Reenviar lo mismo no cambia quién la dio ni cuándo.
    if (igual && !autoriza && (!rebaja || !explica)) return;
    const autorizacion = autoriza
      ? { descuento_autorizado: aImporte(rebaja), descuento_resuelto_por: sesion.idPersona }
      : {
          descuento_autorizado: alumno.descuento_autorizado,
          descuento_resuelto_por: alumno.descuento_autorizado === null ? null : alumno.descuento_resuelto_por,
        };
    const motivo =
      !rebaja || (igual && !explica)
        ? { descuento_motivo: alumno.descuento_motivo, descuento_motivo_codigo: alumno.descuento_motivo_codigo }
        : await this.motivo(turno, porque, index);
    await this.escribir(
      turno,
      cita.id_cita,
      alumno.id_estudiante,
      rebaja
        ? {
            ...SIN_REBAJA,
            ...autorizacion,
            ...motivo,
            descuento_monto: aImporte(rebaja),
            descuento_por: igual ? alumno.descuento_por : sesion.idPersona,
            // La misma rebaja sigue llevando lo que ya se decidió sobre ella.
            descuento_rechazado: igual ? alumno.descuento_rechazado : null,
          }
        : { ...SIN_REBAJA, ...(autoriza ? {} : autorizacion) },
    );
  }

  private async motivo({ manager }: Turno, { motivo_rebaja, detalle_rebaja, motivo }: Porque, index?: number) {
    if (motivo) return { descuento_motivo: motivo, descuento_motivo_codigo: null };
    if (!motivo_rebaja) throw falta('motivo_rebaja', 'Elige el motivo de la rebaja.', index);
    const [elegido] = (await manager.query(
      `SELECT etiqueta, pide_detalle FROM servicios_educativos.motivo_rebaja
        WHERE codigo = $1 AND LOWER(estado_registro) = 'activo'`,
      [motivo_rebaja],
    )) as Array<{ etiqueta: string; pide_detalle: boolean }>;
    if (!elegido) throw regla('REFERENCIA_INEXISTENTE', 'motivo_rebaja', 'Ese motivo de rebaja no existe.', index);
    if (elegido.pide_detalle && !detalle_rebaja) {
      throw falta('detalle_rebaja', 'Escribe por qué se rebaja.', index);
    }
    const texto = detalle_rebaja ? `${elegido.etiqueta}: ${detalle_rebaja}` : elegido.etiqueta;
    return { descuento_motivo: texto.slice(0, 200), descuento_motivo_codigo: motivo_rebaja };
  }

  private async escribir({ manager, sesion }: Turno, id: string, idEstudiante: string, rebaja: Rebaja): Promise<void> {
    await manager.query(
      `UPDATE servicios_educativos.cita_estudiante
          SET id_usuario_modificacion = $3, ${COLUMNAS.map((columna, i) => `${columna} = $${i + 4}`).join(', ')}
        WHERE id_cita = $1 AND id_estudiante = $2`,
      [id, idEstudiante, sesion.idPersona, ...COLUMNAS.map((columna) => rebaja[columna])],
    );
  }

  /** La cita cambia de versión: quien la tenía abierta se entera. */
  private async tocar({ manager, sesion }: Turno, id: string): Promise<void> {
    await manager.query(`UPDATE servicios_educativos.cita SET id_usuario_modificacion = $2 WHERE id_cita = $1`, [
      id,
      sesion.idPersona,
    ]);
  }
}

const propia = () =>
  new ErrorNegocio(403, 'Tú diste esta rebaja o la clase es tuya: tiene que decidirlo otra persona.', {
    code: 'SEPARACION_DE_FUNCIONES',
  });
