import { crearEntorno, Entorno, Fila } from './entorno';

jest.setTimeout(180000);

/**
 * Barre las restricciones de la base buscando reglas que se contradicen: las que, juntas,
 * impiden guardar algo que cada una por separado admite.
 */
let e: Entorno;
beforeAll(async () => {
  e = await crearEntorno('restricciones');
});
afterAll(() => e?.cerrar());

/** La misma columna con dos claves foráneas a destinos distintos, o al mismo con distinto borrado. */
async function clavesContradictorias(): Promise<string[]> {
  const filas = await e.sql(`
    SELECT a.conrelid::regclass::text || ': ' || a.conname || ' y ' || b.conname AS par
      FROM pg_constraint a
      JOIN pg_constraint b ON b.conrelid = a.conrelid AND b.oid > a.oid AND b.contype = 'f' AND a.conkey && b.conkey
     WHERE a.contype = 'f'
       AND (a.confrelid <> b.confrelid OR a.confkey <> b.confkey OR a.confdeltype <> b.confdeltype)
       -- Una clave compuesta que comparte columna con otra simple hacia otra tabla es normal.
       AND a.conkey <@ b.conkey AND b.conkey <@ a.conkey
     ORDER BY 1`);
  return filas.map(({ par }) => par);
}

/** Borrar el destino pone NULL en una columna que no lo admite. */
async function borradosImposibles(): Promise<string[]> {
  const filas = await e.sql(`
    SELECT c.conrelid::regclass::text || ': ' || c.conname AS clave
      FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (COALESCE(c.confdelsetcols, c.conkey))
     WHERE c.contype = 'f' AND c.confdeltype = 'n' AND a.attnotnull ORDER BY 1`);
  return filas.map(({ clave }) => clave);
}

interface Regla {
  tabla: string;
  nombre: string;
  expresion: string;
  columnas: string[];
}

const LITERAL = /'((?:[^']|'')*)'::/g;
const literales = (texto: string) => [...texto.matchAll(LITERAL)].map((hallado) => hallado[1]);
/** Opciones que la regla compara con esa columna, y no con otra: `(estado)::text = ANY (ARRAY['A', 'B'])`. */
function opcionesDe({ expresion }: Regla, columna: string): string[] {
  const comparacion = new RegExp(
    `\\b${columna}\\)*(?:::\\w+)?\\)*\\s*(?:=|<>)\\s*(?:ANY \\(+ARRAY\\[([^\\]]*)\\]|('(?:[^']|'')*'::))`,
    'g',
  );
  return [...expresion.matchAll(comparacion)].flatMap(([, lista, uno]) => literales(lista ?? uno));
}
const TOPE_DE_CASOS = 200_000;

/**
 * Prueba cada par de CHECK de una tabla con todos los valores que nombran. Si una opción de
 * lista cumple el primero y nunca los dos a la vez, el segundo la prohíbe siempre.
 */
async function checksContradictorios(): Promise<{ revisados: number; choques: string[] }> {
  const reglas = (await e.sql(`
    SELECT c.conrelid::regclass::text AS tabla, c.conname AS nombre, pg_get_expr(c.conbin, c.conrelid) AS expresion,
           ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)) AS columnas
      FROM pg_constraint c WHERE c.contype = 'c' AND c.conrelid <> 0 AND cardinality(c.conkey) > 0 ORDER BY 1, 2`)) as Regla[];
  const tipos = new Map<string, Fila>();
  for (const fila of await e.sql(`
    SELECT a.attrelid::regclass::text || '.' || a.attname AS clave, format_type(a.atttypid, a.atttypmod) AS tipo,
           t.typcategory::text AS clase, a.attnotnull AS obligatoria,
           ARRAY(SELECT v.enumlabel::text FROM pg_enum v WHERE v.enumtypid = t.oid) AS etiquetas
      FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid JOIN pg_class c ON c.oid = a.attrelid
     WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind = 'r'`)) {
    tipos.set(fila.clave, fila);
  }

  const choques: string[] = [];
  let revisados = 0;
  for (const una of reglas) {
    for (const otra of reglas) {
      if (una === otra || una.tabla !== otra.tabla) continue;
      const comunes = una.columnas.filter((columna) => otra.columnas.includes(columna));
      const columnas = [...new Set([...una.columnas, ...otra.columnas])];
      const opciones = [...new Set([...literales(una.expresion), ...literales(otra.expresion)])];
      if (comunes.length === 0) continue;

      const dominios = columnas.map((columna) => {
        const { tipo, clase, obligatoria, etiquetas } = tipos.get(`${una.tabla}.${columna}`) as Fila;
        const muestras: Record<string, string[]> = {
          N: ['0', '1', '12'],
          B: ['true', 'false'],
          D: ['2026-01-01', '2026-06-01'],
          S: [...opciones, 'texto'],
          E: etiquetas,
        };
        const base = clase === 'D' && /^time/.test(tipo) && !/stamp/.test(tipo) ? ['08:00', '09:00'] : muestras[clase];
        return { columna, tipo, valores: base && [...base, ...(obligatoria ? [] : [null])] };
      });
      const casos = dominios.reduce((total, { valores }) => total * (valores?.length ?? 0), 1);
      if (casos === 0 || casos > TOPE_DE_CASOS) continue;
      revisados += 1;

      const origen = dominios
        .map(({ columna, tipo }, i) => `(SELECT unnest($${i + 1}::text[])::${tipo} AS "${columna}") AS d${i}`)
        .join(' CROSS JOIN ');
      for (const columna of comunes) {
        if (!['S', 'E'].includes((tipos.get(`${una.tabla}.${columna}`) as Fila).clase)) continue;
        const filas = await e.sql(
          `SELECT "${columna}"::text AS valor FROM ${origen} WHERE "${columna}"::text = ANY ($${dominios.length + 1})
            GROUP BY 1 HAVING bool_or(COALESCE((${una.expresion}), true))
                      AND NOT bool_or(COALESCE((${una.expresion}), true) AND COALESCE((${otra.expresion}), true))`,
          [...dominios.map(({ valores }) => valores), opcionesDe(una, columna)],
        );
        for (const { valor } of filas) {
          choques.push(`${una.tabla}.${columna} = ${valor}: ${una.nombre} lo admite y ${otra.nombre} nunca`);
        }
      }
    }
  }
  return { revisados, choques: choques.sort() };
}

/** El valor por defecto de la columna incumple una regla de esa sola columna. */
async function porDefectoInvalidos(): Promise<string[]> {
  const candidatos = await e.sql(`
    SELECT c.conrelid::regclass::text AS tabla, c.conname AS nombre, a.attname AS columna,
           format_type(a.atttypid, a.atttypmod) AS tipo, pg_get_expr(d.adbin, d.adrelid) AS valor,
           pg_get_expr(c.conbin, c.conrelid) AS expresion
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND c.conkey = ARRAY[a.attnum]
      JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE c.contype = 'c' AND pg_get_expr(d.adbin, d.adrelid) NOT LIKE 'nextval%'`);
  const invalidos: string[] = [];
  for (const { tabla, nombre, columna, tipo, valor, expresion } of candidatos) {
    const [{ cumple }] = await e.sql(
      `SELECT COALESCE((${expresion}), true) AS cumple FROM (SELECT (${valor})::${tipo} AS "${columna}") AS fila`,
    );
    if (!cumple) invalidos.push(`${tabla}.${columna}: ${nombre}`);
  }
  return invalidos;
}

it('ninguna columna apunta a dos tablas a la vez', async () => {
  expect(await clavesContradictorias()).toEqual([]);
});

it('ningún borrado deja vacía una columna obligatoria', async () => {
  expect(await borradosImposibles()).toEqual([]);
});

it('ninguna opción admitida por una regla está prohibida siempre por otra', async () => {
  const { revisados, choques } = await checksContradictorios();
  expect(revisados).toBeGreaterThan(50);
  expect(choques).toEqual([]);
});

it('ningún valor por defecto incumple su propia regla', async () => {
  expect(await porDefectoInvalidos()).toEqual([]);
});

it('el barrido sí detecta las contradicciones cuando existen', async () => {
  await e.sql(`
    CREATE SCHEMA prueba_barrido;
    CREATE TABLE prueba_barrido.mala (
      id_tutor bigint NOT NULL REFERENCES persona.persona_tutor (id_tutor) ON DELETE SET NULL,
      estado text NOT NULL DEFAULT 'NUEVA' CHECK (estado IN ('ABIERTA', 'CERRADA')),
      salida timestamp,
      CONSTRAINT doble FOREIGN KEY (id_tutor) REFERENCES administracion.empleado (id_empleado),
      CONSTRAINT otra_lista CHECK (estado IN ('ABIERTA', 'ANULADA')),
      CONSTRAINT con_salida CHECK (estado <> 'ABIERTA' OR salida IS NOT NULL),
      CONSTRAINT sin_salida CHECK (estado <> 'ABIERTA' OR salida IS NULL))`);
  try {
    expect((await clavesContradictorias()).join()).toMatch(/prueba_barrido\.mala/);
    expect((await borradosImposibles()).join()).toMatch(/prueba_barrido\.mala/);
    expect((await porDefectoInvalidos()).join()).toMatch(/prueba_barrido\.mala\.estado/);
    const choques = (await checksContradictorios()).choques.join('\n');
    expect(choques).toMatch(/estado = CERRADA: mala_estado_check lo admite y otra_lista nunca/);
    expect(choques).toMatch(/estado = ABIERTA: con_salida lo admite y sin_salida nunca/);
  } finally {
    await e.sql(`DROP SCHEMA prueba_barrido CASCADE`);
  }
});
