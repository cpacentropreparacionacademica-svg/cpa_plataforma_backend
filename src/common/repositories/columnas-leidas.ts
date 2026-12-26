import { ResourceConfig } from '../../modules/resource-registry';

const numeroDe = (llave: string): string =>
  `(SELECT n.numero FROM contabilidad.asiento_numero n WHERE n.id_transaccion = transaccion.${llave})`;

/**
 * Datos que se leen junto con el registro aunque no sean columnas de su tabla.
 *
 * El asiento se conoce por su número (AS-2026-0028), el mismo de los libros y los recibos.
 * Su llave interna es otra cifra: enseñarla como número lleva a abrir el asiento equivocado.
 */
const LEIDAS: Record<string, string> = {
  'contabilidad.transaccion': `${numeroDe('id_transaccion')} AS numero_asiento, ${numeroDe('id_transaccion_revertida')} AS numero_asiento_revertido`,
};

export const columnasLeidas = ({ schema, tableName }: Pick<ResourceConfig, 'schema' | 'tableName'>): string => {
  const extra = LEIDAS[`${schema}.${tableName}`];
  return extra ? `*, ${extra}` : '*';
};
