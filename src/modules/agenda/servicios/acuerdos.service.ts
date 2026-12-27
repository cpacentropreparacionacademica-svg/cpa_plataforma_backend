import { Injectable } from '@nestjs/common';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { regla } from '../agenda.errores';
import { aCentavos, aImporte } from '../dominio/dinero';
import type { AcuerdoDto } from '../dto/citas.dto';
import type { DescuentoDto } from '../dto/rebajas.dto';
import { Rebaja, SIN_REBAJA } from './cita-plan';
import type { AlumnoFila } from './citas.repository';
import { motivoDeRebaja } from './motivo-rebaja';
import type { Turno } from './motor-agenda.service';
import type { SesionAgenda } from './sesion-agenda.service';

export type Porque = Pick<DescuentoDto, 'motivo_rebaja' | 'detalle_rebaja' | 'motivo'>;
type Quien = Pick<Turno, 'manager' | 'sesion'>;
type Motivo = Pick<Rebaja, 'descuento_motivo' | 'descuento_motivo_codigo'>;

/** Qué rebaja resulta de lo acordado con un alumno. Aquí se calcula; quién la guarda depende de la operación. */
@Injectable()
export class AcuerdosService {
  /** En centavos. */
  rebaja({ precio }: Pick<AlumnoFila, 'precio'>, acordado: string, index?: number): number {
    const rebaja = aCentavos(precio) - aCentavos(acordado);
    if (rebaja >= 0) return rebaja;
    const mensaje = `El total acordado no puede pasar del precio de lista, Bs ${precio}.`;
    throw regla('ACORDADO_MAYOR_AL_PRECIO', 'total_acordado', mensaje, index);
  }

  /** `null`: queda como estaba. Reenviar lo mismo no cambia quién la dio ni cuándo. */
  async calcular(
    { manager, sesion }: Quien,
    alumno: AlumnoFila,
    rebaja: number,
    porque: Porque,
    index?: number,
    motivoDe: () => Promise<Motivo> = () => motivoDeRebaja(manager, porque, index),
  ): Promise<Rebaja | null> {
    if (rebaja && alumno.id_estudiante === sesion.idPersona) throw propia();
    const igual = rebaja === aCentavos(alumno.descuento_monto);
    const explica = Boolean(porque.motivo_rebaja || porque.detalle_rebaja || porque.motivo);
    if (igual && (!rebaja || !explica)) return null;
    const autorizacion = {
      descuento_autorizado: alumno.descuento_autorizado,
      descuento_resuelto_por: alumno.descuento_autorizado === null ? null : alumno.descuento_resuelto_por,
    };
    if (!rebaja) return { ...SIN_REBAJA, ...autorizacion };
    return {
      ...SIN_REBAJA,
      ...autorizacion,
      ...(await motivoDe()),
      descuento_monto: aImporte(rebaja),
      descuento_por: igual ? alumno.descuento_por : sesion.idPersona,
      // La misma rebaja sigue llevando lo que ya se decidió sobre ella.
      descuento_rechazado: igual ? alumno.descuento_rechazado : null,
    };
  }

  /**
   * Pone lo acordado al crear o editar, en cada clase alcanzada. Pide el mismo permiso que acordarlo
   * aparte. `vistaPrevia`: el motivo todavía no hace falta.
   */
  async aplicar(
    quien: Quien,
    clases: AlumnoFila[][],
    acuerdos: AcuerdoDto[] | undefined,
    vistaPrevia = false,
  ): Promise<AlumnoFila[][]> {
    if (!acuerdos?.length) return clases;
    this.exigirPermiso(quien.sesion);
    const motivos = new Map<number, Promise<Motivo>>();
    const motivoDe = (index: number) => {
      const pedido = motivos.get(index) ?? motivoDeRebaja(quien.manager, acuerdos[index], index);
      motivos.set(index, pedido);
      return pedido;
    };
    const sinMotivo = () => Promise.resolve({ descuento_motivo: null, descuento_motivo_codigo: null });
    const usados = new Set<number>();
    const resultado: AlumnoFila[][] = [];
    for (const alumnos of clases) {
      const suyos: AlumnoFila[] = [];
      for (const alumno of alumnos) {
        const index = acuerdos.findIndex(({ id_estudiante }) => id_estudiante === alumno.id_estudiante);
        if (index < 0 || alumno.estado === 'RETIRADO') {
          suyos.push(alumno);
          continue;
        }
        usados.add(index);
        const acuerdo = acuerdos[index];
        const rebaja = this.rebaja(alumno, acuerdo.total_acordado, index);
        const pedido = vistaPrevia ? sinMotivo : () => motivoDe(index);
        suyos.push({ ...alumno, ...(await this.calcular(quien, alumno, rebaja, acuerdo, index, pedido)) });
      }
      resultado.push(suyos);
    }
    const ajeno = acuerdos.findIndex((_, index) => !usados.has(index));
    if (ajeno < 0) return resultado;
    throw regla('REFERENCIA_INEXISTENTE', 'acuerdos', 'Ese alumno no está en la clase.', ajeno);
  }

  /** Por la puerta del tutor, el de sus clases; por la de coordinación, el de acordar rebajas. */
  private exigirPermiso(sesion: SesionAgenda): void {
    const permiso = sesion.soloLoMio ? 'TUTORIA.CITAS.DICTAR' : 'SERVICIOS_EDUCATIVOS.DESCUENTO.ACORDAR';
    if (sesion.puede(permiso)) return;
    throw new ErrorNegocio(403, 'No tienes permiso para acordar otro precio.', {
      code: 'SIN_PERMISO',
      field: 'acuerdos',
    });
  }
}

export const propia = () =>
  new ErrorNegocio(403, 'Tú diste esta rebaja, o es de tu propia clase: tiene que decidirlo otra persona.', {
    code: 'SEPARACION_DE_FUNCIONES',
  });
