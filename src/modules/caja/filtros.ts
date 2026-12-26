import { HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { exigirFecha } from '../../common/utils/fecha-negocio.util';

/** Parámetros de consulta aceptados. `$?` es el valor recibido. */
export type Filtros = Record<string, { sql: string; valido: RegExp }>;

const PAGINACION = ['page', 'limit', 'offset'];

/** Un filtro desconocido o mal escrito se rechaza: ignorarlo haría creer que la lista responde a lo pedido. */
export function leerFiltros(filtros: Filtros, query: Record<string, unknown>): { where: string; valores: unknown[] } {
  const valores: unknown[] = [];
  const partes = ['true'];
  for (const [nombre, valor] of Object.entries(query)) {
    if (PAGINACION.includes(nombre) || valor === '') continue;
    const filtro = Object.prototype.hasOwnProperty.call(filtros, nombre) ? filtros[nombre] : undefined;
    if (!filtro || typeof valor !== 'string' || !filtro.valido.test(valor)) {
      throw new ErrorNegocio(HttpStatus.BAD_REQUEST, `El filtro ${nombre.slice(0, 40)} no es válido.`, {
        code: 'PARAMETRO_INVALIDO',
        field: nombre.slice(0, 40),
      });
    }
    valores.push(nombre === 'desde' || nombre === 'hasta' ? exigirFecha(valor, nombre) : valor);
    partes.push(filtro.sql.replace('$?', `$${valores.length}`));
  }
  return { where: partes.join(' AND '), valores };
}
