import { DataSource } from 'typeorm';
import { NotFoundException } from '@nestjs/common';
import { parseEnteroPositivoOpcional } from './reportes-query.util';

type Query = Record<string, unknown>;

/**
 * Los asientos de cierre no deben vaciar los reportes del año cerrado. `inicio` es el parámetro con el
 * primer día de la gestión consultada:
 *   - el cierre de balance y su apertura se anulan entre sí: nunca se cuentan;
 *   - el cierre de resultados de esa gestión tampoco; el de los años anteriores sí, y por eso sus
 *     ingresos y gastos ya no aparecen acumulados.
 */
export function sinCierre(inicio: string): string {
  return `(clase IS NULL OR clase NOT IN ('CIERRE_BALANCE', 'APERTURA', 'CIERRE_RESULTADOS')
           OR (clase = 'CIERRE_RESULTADOS' AND fecha_transaccion < ${inicio}::date))`;
}

/** Primer día de la gestión de esa fecha; si aún no se creó, el siguiente al de la última. */
export async function inicioDeGestion(dataSource: DataSource, fecha: string): Promise<string | null> {
  const [{ inicio }] = (await dataSource.query(
    `SELECT COALESCE((SELECT fecha_inicio FROM contabilidad.gestion_contable WHERE $1::date BETWEEN fecha_inicio AND fecha_fin),
                     (SELECT MAX(fecha_fin) + 1 FROM contabilidad.gestion_contable WHERE fecha_fin < $1::date))::text AS inicio`,
    [fecha],
  )) as Array<{ inicio: string | null }>;
  return inicio;
}

/** `idGestion` sustituye a las fechas. */
export async function conGestion(dataSource: DataSource, query: Query): Promise<Query> {
  const id = parseEnteroPositivoOpcional(query.idGestion ?? query.id_gestion, 'idGestion');
  if (!id) return query;
  const [gestion] = (await dataSource.query(
    `SELECT fecha_inicio::text AS desde, fecha_fin::text AS hasta FROM contabilidad.gestion_contable WHERE id_gestion = $1`,
    [id],
  )) as Array<{ desde: string; hasta: string }>;
  if (!gestion) throw new NotFoundException('No existe esa gestión contable.');
  return { ...query, ...gestion, fechaCorte: gestion.hasta, fecha_corte: gestion.hasta };
}

export const pideCierre = (query: Query, porDefecto: boolean): boolean => {
  const valor = query.incluirCierre ?? query.incluir_cierre;
  return valor === undefined || valor === '' ? porDefecto : ['true', '1', 'si'].includes(String(valor).toLowerCase());
};
