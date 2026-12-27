import { HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { exigirFechaContable } from '../../../common/utils/fecha-negocio.util';
import { falta, regla } from '../cobros.comun';
import type { RenglonDto } from './cobro.dto';
import type { Renglon } from './cobro-renglones.service';
import type { SesionCobros } from './sesion-cobros';

/** Algo que se le cobra a un alumno y no está en ningún catálogo, o lo que ya debía antes del sistema. */
export function cargo(
  { clase, concepto, fecha_origen }: RenglonDto,
  importe: number,
  fecha: string,
  index: number,
): Renglon {
  if (!clase) throw falta('clase', 'Di si es otro cobro o una deuda anterior.', index);
  if (!concepto) throw falta('concepto', 'Escribe qué se le cobra.', index);
  if (!fecha_origen) return { tipo: 'CARGO', clase, concepto, importe };
  if (exigirFechaContable(fecha_origen, 'fecha_origen') > fecha) {
    throw regla('FECHA_INVALIDA', 'fecha_origen', `La deuda no puede ser posterior a este cobro (${fecha}).`, index);
  }
  return { tipo: 'CARGO', clase, concepto, importe, fecha_origen };
}

/** El cajero deja debiendo lo que vende; una deuda escrita a mano la crea otra persona. */
export function exigirPoderCargar({ creaCargos }: SesionCobros, renglones: RenglonDto[]): void {
  const index = renglones.findIndex(({ tipo }) => tipo === 'CARGO');
  if (index < 0 || creaCargos) return;
  throw new ErrorNegocio(
    HttpStatus.FORBIDDEN,
    'No puedes crear un cobro fuera del catálogo ni una deuda anterior. Pídelo a administración o a contabilidad.',
    { code: 'SIN_PERMISO', field: 'tipo', index },
  );
}
