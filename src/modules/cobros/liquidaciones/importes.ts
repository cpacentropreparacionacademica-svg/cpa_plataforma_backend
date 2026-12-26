import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { falta } from '../cobros.comun';
import type { PrepararLiquidacionDto } from './liquidaciones.dto';
import type { Renglon } from './liquidaciones.lectura';

export const incluidas = <T extends { con_calendario: boolean }>(pendientes: T[], sinCalendario = false): T[] =>
  pendientes.filter(({ con_calendario }) => con_calendario || sinCalendario);

/** En centavos. */
export const sumarClases = (clases: Renglon[]): number =>
  clases.reduce((total, { importe }) => total + aCentavos(importe), 0);

/** En centavos y con su signo: puede restar. */
export function ajusteDe({ ajuste, motivo_ajuste }: PrepararLiquidacionDto): number {
  if (!ajuste) return 0;
  const centavos = ajuste.startsWith('-') ? -aCentavos(ajuste.slice(1)) : aCentavos(ajuste);
  if (centavos && !motivo_ajuste) throw falta('motivo_ajuste', 'Escribe el motivo del ajuste.');
  return centavos;
}

export const conSigno = (centavos: number): string => `${centavos < 0 ? '-' : ''}${aImporte(Math.abs(centavos))}`;
