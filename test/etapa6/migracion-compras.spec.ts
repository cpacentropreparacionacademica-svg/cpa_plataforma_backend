import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { descuadres } from '../etapa1/cuadre';
import { crearLote, crearProducto, unico } from '../etapa1/datos';
import { crearEntorno, Entorno } from '../etapa1/entorno';

jest.setTimeout(240000);
const CARPETA = path.resolve(__dirname, '../../docs/db/migrations');
const NUEVAS = readdirSync(CARPETA)
  .filter((nombre) => /^09[0-4]_/.test(nombre))
  .sort();

let e: Entorno;
beforeAll(async () => {
  e = await crearEntorno('migracion_compras');
});
afterAll(() => e?.cerrar());

/** Lo que las migraciones no pueden cambiar. */
const foto = () =>
  e.sql(
    `SELECT (SELECT json_agg(l ORDER BY id_lote) FROM inventario.bien_lote l)::text AS lotes,
            (SELECT json_agg(s ORDER BY id_bien) FROM inventario.v_stock_bien s)::text AS existencias,
            (SELECT json_agg(d ORDER BY id_deuda) FROM deuda.deuda d)::text AS deudas,
            (SELECT json_agg(p ORDER BY id_pago) FROM deuda.pago p)::text AS cuotas,
            (SELECT json_agg(o ORDER BY codigo) FROM contabilidad.configuracion_cuenta_operativa o)::text AS cuentas,
            (SELECT count(*) FROM contabilidad.transaccion)::int AS asientos,
            pg_get_viewdef('contabilidad.v_movimiento_caja'::regclass) AS caja`,
  );

it('repetirlas con datos no cambia nada, ni pisa la cuenta que eligió el contador', async () => {
  const id_bien = await crearProducto(e);
  await crearLote(e, id_bien, 3, 3.3333, '2026-04-01');
  await e.sql(
    `INSERT INTO inventario.movimiento_detalle (id_bien, cantidad, tipo_movimiento) VALUES ($1, 1, 'ENTRADA')`,
    [id_bien],
  );
  const [{ id_proveedor }] = await e.sql(
    `INSERT INTO persona.proveedor (nombre_proveedor) VALUES ($1) RETURNING id_proveedor`,
    [unico('Banco')],
  );
  const [{ id_deuda }] = await e.sql(
    `INSERT INTO deuda.deuda (id_proveedor, monto_inicial, tasa_anual, tipo_tasa, plazo_meses) VALUES ($1, 100, 0, 'SIMPLE', 2) RETURNING id_deuda`,
    [id_proveedor],
  );
  await e.sql('INSERT INTO deuda.pago (id_deuda, capital_amortizado) VALUES ($1, 10)', [id_deuda]);
  await e.sql(
    `UPDATE contabilidad.configuracion_cuenta_operativa SET por_confirmar = false,
            id_cuenta = (SELECT id_cuenta FROM contabilidad.cuenta WHERE codigo = '5.3.001') WHERE codigo = 'GASTO_COMPRA_VARIOS'`,
  );
  const antes = await foto();
  expect(NUEVAS).toHaveLength(5);
  for (let vez = 0; vez < 2; vez += 1)
    for (const nombre of NUEVAS) await e.sql(`BEGIN; ${readFileSync(path.join(CARPETA, nombre), 'utf8')}; COMMIT`);
  expect(await foto()).toEqual(antes);
  expect(await descuadres(e)).toEqual({});
  // Lo anterior queda a la espera del contador: nada se contabiliza solo.
  const pendientes = await e.sql(
    'SELECT origen, importe::float8 AS importe FROM contabilidad.v_movimiento_sin_asiento ORDER BY origen',
  );
  expect(pendientes).toEqual([
    { origen: 'CUOTA', importe: 10 },
    { origen: 'DEUDA', importe: 100 },
    { origen: 'LOTE', importe: 10 },
    { origen: 'MOVIMIENTO', importe: 5 },
  ]);
});

it('la caja conserva las columnas que otra migración le haya agregado', async () => {
  const [{ definicion }] = await e.sql(
    `SELECT rtrim(pg_get_viewdef('contabilidad.v_movimiento_caja_cobros'::regclass), ';') AS definicion`,
  );
  await e.sql(
    `CREATE OR REPLACE VIEW contabilidad.v_movimiento_caja AS SELECT c.*, 7::bigint AS otra FROM (${definicion}) c`,
  );
  const [caja] = NUEVAS.filter((nombre) => nombre.startsWith('093'));
  await e.sql(`BEGIN; ${readFileSync(path.join(CARPETA, caja), 'utf8')}; COMMIT`);
  const [{ columnas, salidas }] = await e.sql(
    `SELECT (SELECT string_agg(attname, ',' ORDER BY attnum) FROM pg_attribute WHERE attrelid = 'contabilidad.v_movimiento_caja'::regclass AND attnum > 12) AS columnas,
            pg_get_viewdef('contabilidad.v_movimiento_caja'::regclass) ~ 'caja_salida' AS salidas`,
  );
  expect([columnas, salidas]).toEqual([expect.stringMatching(/^posterior,(.+,)?otra$/), true]);
});
