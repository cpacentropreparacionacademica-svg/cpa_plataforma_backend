import { spawn } from 'child_process';
import path from 'path';
import { Client } from 'pg';
import { migrarHastaAntesDe } from '../../etapa2/migraciones-anteriores';
import { assertDisposableDatabase } from '../../support/disposable-database';

jest.setTimeout(240000);

/** La conciliación se instala con la versión anterior atendiendo. */
const base = `cpa_desechable_conciliacion_marcha_${process.pid}`;
const conexion = (database: string) => new Client({ database });

async function administrar(sentencia: string): Promise<void> {
  const cliente = conexion(process.env.PGDATABASE_ADMIN || 'postgres');
  await cliente.connect();
  await cliente.query(sentencia).finally(() => cliente.end());
}

let api: Client;
beforeEach(async () => {
  assertDisposableDatabase({ ...process.env, PGDATABASE: base });
  await administrar(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
  await administrar(`CREATE DATABASE ${base}`);
  api = conexion(base);
  await api.connect();
  await migrarHastaAntesDe(api, '084');
});
afterEach(async () => {
  await api.end();
  await administrar(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
});

function migrar(): Promise<{ codigo: number | null; salida: string }> {
  const proceso = spawn('node', ['scripts/migrate-prod.js'], {
    cwd: path.resolve(__dirname, '../../..'),
    env: { ...process.env, PGDATABASE: base },
  });
  let salida = '';
  proceso.stdout.on('data', (texto) => (salida += texto));
  proceso.stderr.on('data', (texto) => (salida += texto));
  return new Promise((resolver) => proceso.on('close', (codigo) => resolver({ codigo, salida })));
}

async function esperarALaMigracion(): Promise<void> {
  const vigia = conexion(base);
  await vigia.connect();
  try {
    for (let i = 0; i < 300; i += 1) {
      const { rows } = await vigia.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = 'cpa-schema-migrator' AND wait_event_type = 'Lock'`);
      if (rows.length) return;
      await new Promise((seguir) => setTimeout(seguir, 50));
    }
    throw new Error('La migración no llegó a esperar: la prueba no prueba nada.');
  } finally {
    await vigia.end();
  }
}

const PERSONA = `INSERT INTO persona.persona (nombres) VALUES ('En curso')`;
const ASIENTO = `WITH t AS (INSERT INTO contabilidad.transaccion (fecha_transaccion, tipo_transaccion, glosa)
    VALUES (CURRENT_DATE, 'GENERAL', 'En curso') RETURNING id_transaccion)
  INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber)
  SELECT t.id_transaccion, c.id_cuenta, x.debe, x.haber FROM t, (VALUES ('1.1.01.013', 40, 0), ('4.1.01.001', 0, 40)) x(codigo, debe, haber)
    JOIN contabilidad.cuenta c USING (codigo)`;
const CUENTA = `UPDATE contabilidad.cuenta SET nombre_cuenta = nombre_cuenta WHERE codigo = '1.1.01.003'`;

it.each([
  ['persona y luego asiento', PERSONA, ASIENTO],
  ['asiento y luego persona', ASIENTO, PERSONA],
  ['asiento y luego cuenta', ASIENTO, CUENTA],
  ['cuenta y luego asiento', CUENTA, ASIENTO],
  ['persona y luego cuenta', PERSONA, CUENTA],
  ['cuenta y luego persona', CUENTA, PERSONA],
])('no se traba con una operación a medias ni pierde nada: %s', async (_nombre, primera, segunda) => {
  await api.query('BEGIN');
  await api.query(primera);
  const migracion = migrar();
  await esperarALaMigracion();
  await new Promise((seguir) => setTimeout(seguir, 300));
  await api.query(segunda);
  await api.query('COMMIT');
  expect(await migracion).toMatchObject({ codigo: 0 });
  const otra = await migrar();
  expect([otra.codigo, /^RUN/m.test(otra.salida)]).toEqual([0, false]);
  const { rows } = await api.query(`SELECT COUNT(*)::int AS n FROM contabilidad.transaccion WHERE glosa = 'En curso'`);
  expect(rows[0].n).toBe([primera, segunda].includes(ASIENTO) ? 1 : 0);
});
