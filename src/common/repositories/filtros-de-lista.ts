import type { ResourceConfig } from '../../modules/resource-registry';
import { quoteIdentifier, sinTildes } from '../utils/sql.util';

const SI = ['true', '1', 'si', 'sí'];

/** Los filtros fijos de un recurso. Donde se permite, quien lo pide ve también lo inactivo, para reactivarlo. */
export function filtrosFijos(resource: ResourceConfig, query: Record<string, unknown>): Record<string, unknown> {
  const { estado_registro: _estado, ...otros } = resource.defaultFilters ?? {};
  const pideInactivos = Boolean(query.estado_registro) || SI.includes(String(query.includeInactive ?? '').toLowerCase());
  return resource.muestraInactivos && pideInactivos ? otros : (resource.defaultFilters ?? {});
}

/** Lo que se escribe en el buscador. Algunas pantallas repiten ahí el valor de un filtro: eso no es buscar. */
export function textoDeBusqueda(resource: ResourceConfig, query: Record<string, unknown>): string {
  const texto = typeof query.search === 'string' ? query.search.trim().slice(0, 100) : '';
  if (!resource.buscarEn || !texto) return '';
  const esFiltro = Object.entries(query).some(
    ([campo, valor]) => !['search', 'q', 'term'].includes(campo) && String(valor).trim() === texto,
  );
  return esFiltro ? '' : texto;
}

export const condicionDeBusqueda = (columnas: string[], parametro: string): string =>
  `strpos(${sinTildes(`CONCAT_WS(' ', ${columnas.map(quoteIdentifier).join(', ')})`)}, ${sinTildes(`${parametro}::text`)}) > 0`;
