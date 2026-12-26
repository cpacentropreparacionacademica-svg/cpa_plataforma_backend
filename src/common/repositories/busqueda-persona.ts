import { quoteIdentifier, sinTildes } from '../utils/sql.util';

/** Lo que identifica a cada ficha además de su nombre. Se busca solo en las que lo tienen. */
const DATOS_DE_LA_FICHA = ['nombre_usuario', 'codigo_estudiante'];
const MAXIMO = 80;

/**
 * Condición de `?search=` para estudiantes, padres, tutores y usuarios: nombre, correo, usuario o
 * código. `parametro` es el lugar del texto. Cada palabra debe aparecer, en cualquier orden.
 */
export function busquedaPorPersona(columnas: ReadonlySet<string>, parametro: string): string {
  const datos = ['p.nombres', 'p.apellidos', 'p.email'].concat(
    DATOS_DE_LA_FICHA.filter((columna) => columnas.has(columna)).map((columna) => `c.${quoteIdentifier(columna)}`),
  );
  const texto = sinTildes(`CONCAT_WS(' ', ${datos.join(', ')})`);
  return `NOT EXISTS (SELECT 1 FROM regexp_split_to_table(${sinTildes(`${parametro}::text`)}, '\\s+') palabra
     WHERE strpos(${texto}, palabra) = 0)`;
}

export function textoBuscado(valor: unknown): string {
  return typeof valor === 'string' ? valor.trim().slice(0, MAXIMO) : '';
}
