import type { EntityManager } from 'typeorm';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import type { DeclaracionFila, DeclaracionesLectura } from './declaraciones.lectura';
import { otraVersion } from './otra-version';

/** Con qué se guarda el anticipo de una declaración: su clase, o ella misma en negativo si no tiene. */
export const claveDeAnticipo = ({ id, id_cita }: Pick<DeclaracionFila, 'id' | 'id_cita'>): string =>
  id_cita ?? `-${id}`;

/** Lo que debía y ya se pagó en caja deja de ser deuda: se paga con ese anticipo. */
export function conLoPagado<T extends { debe: string; saldo_a_favor: string; pagado_en_caja: string }>(alumno: T): T {
  const pagado = aCentavos(alumno.pagado_en_caja);
  return {
    ...alumno,
    debe: aImporte(aCentavos(alumno.debe) - pagado),
    saldo_a_favor: aImporte(aCentavos(alumno.saldo_a_favor) + pagado),
  };
}

/** Lo mismo, escrito en la declaración que se confirma. Requiere a los alumnos bloqueados. */
export async function cubrirConLoPagado(
  manager: EntityManager,
  lectura: DeclaracionesLectura,
  id: string,
  idPersona: string,
): Promise<DeclaracionFila> {
  const fila = await lectura.fila(manager, id);
  const pagados = fila.alumnos.filter(({ pagado_en_caja }) => aCentavos(pagado_en_caja) > 0);
  if (!pagados.length) return fila;
  for (const [i, { id: idEstudiante, nombre, pagado_en_caja: importe }] of pagados.entries()) {
    await otraVersion(
      manager,
      { id, version: fila.version + i },
      { idEstudiante, de: 'debe', a: 'saldo_a_favor', importe },
      { tipo: 'SALDO_A_FAVOR', motivo: `${nombre}: Bs ${importe} que ya pagó en caja`, idPersona },
    );
  }
  return lectura.fila(manager, id);
}
