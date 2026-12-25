import { crearEntorno, Entorno, Fila } from './entorno';
import { RESOURCES } from '../../src/modules/resource-registry';
import { REGLAS_POR_TABLA } from '../../src/modules/catalogos/opciones-reglas';
import { MOTIVOS_CLASE } from '../../src/common/utils/motivo-clase.util';

jest.setTimeout(180000);

let e: Entorno;
let opciones: Record<string, { campos: Record<string, Fila>; reglas: Fila[] }>;

beforeAll(async () => {
  e = await crearEntorno('opciones');
  opciones = (await e.ok('get', 'catalogos/opciones')) as typeof opciones;
});
afterAll(async () => e?.cerrar());

const recursoDe = (tabla: string) => {
  const recurso = RESOURCES.find((r) => `${r.schema}.${r.tableName}` === tabla);
  if (!recurso) throw new Error(`No hay recurso para ${tabla}`);
  return `${recurso.routeModule}/${recurso.routePath}`;
};

/** Evalúa en PostgreSQL los CHECK reales de la tabla sobre una fila hipotética. */
async function incumplidos(tabla: string, fila: Fila): Promise<string[]> {
  const restricciones = await e.sql(
    `SELECT conname, pg_get_expr(conbin, conrelid) AS expresion FROM pg_constraint
      WHERE contype = 'c' AND conrelid = $1::regclass`,
    [tabla],
  );
  const columnas = restricciones.map((r, i) => `(${r.expresion}) IS NOT FALSE AS c${i}`).join(', ');
  const [resultado] = await e.sql(`SELECT ${columnas} FROM jsonb_populate_record(NULL::${tabla}, $1::jsonb)`, [
    JSON.stringify(fila),
  ]);
  return restricciones.filter((_, i) => resultado[`c${i}`] === false).map((r) => r.conname);
}

describe('Opciones de los formularios', () => {
  it('requiere sesión y rechaza recursos desconocidos', async () => {
    expect((await e.llamar('get', 'catalogos/opciones', undefined, { usuario: null })).status).toBe(401);
    expect((await e.llamar('get', 'catalogos/opciones?recurso=no/existe')).status).toBe(404);
    expect((await e.llamar('get', 'catalogos/opciones?recurso=constructor')).status).toBe(404);
  });

  it('cubre todos los recursos registrados', () => {
    expect(Object.keys(opciones).sort()).toEqual(RESOURCES.map((r) => `${r.routeModule}/${r.routePath}`).sort());
  });

  it('cada opción publicada cumple el CHECK de su columna y un valor inventado no', async () => {
    let comprobadas = 0;
    for (const recurso of RESOURCES) {
      const tabla = `${recurso.schema}.${recurso.tableName}`;
      const { campos } = opciones[`${recurso.routeModule}/${recurso.routePath}`];
      const deColumna = await e.sql(
        `SELECT a.attname AS columna, pg_get_expr(k.conbin, k.conrelid) AS expresion
           FROM pg_constraint k JOIN pg_attribute a ON a.attrelid = k.conrelid AND k.conkey = ARRAY[a.attnum]
           JOIN pg_type t ON t.oid = a.atttypid
          WHERE k.contype = 'c' AND k.conrelid = $1::regclass AND t.typtype <> 'e'`,
        [tabla],
      );
      for (const { columna, expresion } of deColumna) {
        if (!campos[columna]) {
          // Lo que no se publica no puede ser una lista: o es del sistema o es un rango.
          expect([tabla, columna, /= ANY/.test(expresion) && !/estado_(documento|pago)/.test(columna)]).toEqual([
            tabla,
            columna,
            false,
          ]);
          continue;
        }
        for (const [valor, esperado] of [
          ...campos[columna].opciones.map((o: Fila) => [o.valor, true]),
          ['ZZ', false],
        ]) {
          const [fila] = await e.sql(
            `SELECT (${expresion}) IS NOT FALSE AS valido FROM jsonb_populate_record(NULL::${tabla}, $1::jsonb)`,
            [JSON.stringify({ [columna]: valor })],
          );
          expect([tabla, columna, valor, fila.valido]).toEqual([tabla, columna, valor, esperado]);
          comprobadas += 1;
        }
      }
    }
    expect(comprobadas).toBeGreaterThan(50);
  });

  it('los enumerados publicados son exactamente los de la base', async () => {
    const enumerados = await e.sql(
      `SELECT format('%s.%s', n.nspname, c.relname) AS tabla, a.attname AS columna, array_agg(v.enumlabel::text ORDER BY v.enumsortorder) AS valores
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid AND c.relkind = 'r'
         JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_enum v ON v.enumtypid = a.atttypid
        WHERE a.attnum > 0 GROUP BY 1, 2`,
    );
    const publicadas = new Set(RESOURCES.map((r) => `${r.schema}.${r.tableName}`));
    for (const { tabla, columna, valores } of enumerados.filter((x) => publicadas.has(x.tabla))) {
      const campo = opciones[recursoDe(tabla)].campos[columna];
      expect([tabla, columna, campo?.opciones.map((o: Fila) => o.valor)]).toEqual([tabla, columna, valores]);
    }
  });

  it('los ocho motivos de clase coinciden en código, base y API', () => {
    const { motivo } = opciones['servicios_educativos/clase-por-hora'].campos;
    expect(motivo.opciones.map((o: Fila) => o.valor).sort()).toEqual([...MOTIVOS_CLASE].map(String).sort());
  });

  /** Valor de ejemplo para un campo exigido por una regla. */
  const ejemplo = (tabla: string, campo: string) =>
    opciones[recursoDe(tabla)].campos[campo]?.opciones[0]?.valor ??
    (/^hora_/.test(campo) ? '2026-07-10T10:00' : /carrera|curso|turno/.test(campo) ? 'X' : 10);

  const casos = Object.entries(REGLAS_POR_TABLA).flatMap(([tabla, reglas]) =>
    reglas.flatMap((regla) => regla.si.valores.map((valor) => ({ tabla, regla, valor }))),
  );

  it.each(casos.map((caso) => [`${caso.tabla}: ${caso.regla.si.campo}=${caso.valor}`, caso] as const))(
    'la regla %s coincide con la restricción de la base',
    async (_nombre, { tabla, regla, valor }) => {
      const nombres = (
        await e.sql(
          `SELECT conname FROM pg_constraint WHERE contype = 'c' AND conrelid = $1::regclass AND array_length(conkey, 1) > 1`,
          [tabla],
        )
      ).map((r) => r.conname);
      const deRelacion = async (fila: Fila) => (await incumplidos(tabla, fila)).filter((n) => nombres.includes(n));

      const valida: Fila = { [regla.si.campo]: valor, ...(regla.fijos ?? {}) };
      if (tabla === 'servicios_educativos.clase_por_hora') valida.hora_llegada = '2026-07-10T08:00';
      if (valor === 'MIXTO') valida.sueldo_mensual = 10;
      for (const campo of regla.obligatorios ?? []) valida[campo] = ejemplo(tabla, campo);
      if (regla.exactamenteUno) {
        const [uno, otro] = regla.exactamenteUno;
        Object.assign(valida, { [uno]: true, [otro]: false });
        expect(await deRelacion({ ...valida, [otro]: true })).not.toEqual([]);
        expect(await deRelacion({ ...valida, [uno]: false })).not.toEqual([]);
      }
      if (tabla === 'contabilidad.grupo_cuenta') {
        const tipo = ['INGRESO', 'GASTO'].includes(valor) ? 'RESULTADOS' : 'BALANCE';
        if (regla.si.campo === 'sub_tipo') valida.tipo = tipo;
        const [campo, valores] = Object.entries(regla.opciones ?? { sub_grupo: [null as unknown as string] })[0];
        const completar = (v: string | null): Fila => {
          const fila: Fila = { ...valida, [campo]: v };
          if (campo === 'sub_tipo') {
            fila.sub_grupo =
              v === 'PATRIMONIO' ? null : ['INGRESO', 'GASTO'].includes(String(v)) ? 'ORDINARIO' : 'CORRIENTE';
          }
          return fila;
        };
        for (const v of valores) expect([v, await deRelacion(completar(v))]).toEqual([v, []]);
        const ajeno =
          campo === 'sub_tipo' ? tipoAjeno(valor) : valores.includes('CORRIENTE') ? 'ORDINARIO' : 'CORRIENTE';
        expect(await incumplidos(tabla, completar(ajeno))).not.toEqual([]);
        return;
      }

      expect(await deRelacion(valida)).toEqual([]);
      for (const campo of regla.obligatorios ?? []) {
        expect([campo, await deRelacion({ ...valida, [campo]: null })]).not.toEqual([campo, []]);
      }
      for (const campo of regla.prohibidos ?? []) {
        expect([campo, await deRelacion({ ...valida, [campo]: ejemplo(tabla, campo) })]).not.toEqual([campo, []]);
      }
    },
  );
});

const tipoAjeno = (tipo: string) => (tipo === 'BALANCE' ? 'INGRESO' : 'ACTIVO');
