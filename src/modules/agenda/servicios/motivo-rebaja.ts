import { falta, regla } from '../agenda.errores';
import type { Db } from './sesion-agenda.service';

export interface PorqueRebaja {
  motivo_rebaja?: string | null;
  detalle_rebaja?: string | null;
  /** Texto libre de las pantallas anteriores a la lista de motivos. */
  motivo?: string | null;
}

/** Por qué se rebaja, de la lista que mantiene administración. Vale para clases y matrículas. */
export async function motivoDeRebaja(
  db: Db,
  { motivo_rebaja, detalle_rebaja, motivo }: PorqueRebaja,
  index?: number,
): Promise<{ descuento_motivo: string; descuento_motivo_codigo: string | null }> {
  if (motivo) return { descuento_motivo: motivo, descuento_motivo_codigo: null };
  if (!motivo_rebaja) throw falta('motivo_rebaja', 'Elige el motivo de la rebaja.', index);
  const [elegido] = (await db.query(
    `SELECT etiqueta, pide_detalle FROM servicios_educativos.motivo_rebaja
      WHERE codigo = $1 AND LOWER(estado_registro) = 'activo'`,
    [motivo_rebaja],
  )) as Array<{ etiqueta: string; pide_detalle: boolean }>;
  if (!elegido) throw regla('REFERENCIA_INEXISTENTE', 'motivo_rebaja', 'Ese motivo de rebaja no existe.', index);
  if (elegido.pide_detalle && !detalle_rebaja) throw falta('detalle_rebaja', 'Escribe por qué se rebaja.', index);
  const texto = detalle_rebaja ? `${elegido.etiqueta}: ${detalle_rebaja}` : elegido.etiqueta;
  return { descuento_motivo: texto.slice(0, 200), descuento_motivo_codigo: motivo_rebaja };
}
