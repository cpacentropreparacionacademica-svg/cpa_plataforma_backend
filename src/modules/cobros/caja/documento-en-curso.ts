import type { EntityManager } from 'typeorm';

/**
 * Mientras dura el trabajo, lo que apartó ese documento no lo frena a él mismo: es el que se está
 * corrigiendo, asentando o deshaciendo. Lo leen los triggers de la base.
 */
export async function conDocumento<T>(manager: EntityManager, numero: string, trabajo: () => Promise<T>): Promise<T> {
  const fijar = (valor: string) => manager.query(`SELECT set_config('cpa.documento_en_curso', $1, true)`, [valor]);
  await fijar(numero);
  const hecho = await trabajo();
  await fijar('');
  return hecho;
}
