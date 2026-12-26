import { spawn } from 'child_process';
import path from 'path';
import { Client } from 'pg';
import { migrarHastaAntesDe } from '../etapa2/migraciones-anteriores';
import { assertDisposableDatabase } from '../support/disposable-database';

jest.setTimeout(240000);

/**
 * El caso real del servidor: las 050 a 054 ya están aplicadas, faltan las 043 a 047 y la API
 * sigue atendiendo. El ejecutor debe aplicar las que faltan aunque su número sea menor.
 */
const base = `cpa_desechable_faltantes_${process.pid}`;
const FALTANTES = /^04[3-7]_/;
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
  await migrarHastaAntesDe(api, '055', FALTANTES);
});
afterEach(async () => {
  await api.end();
  await administrar(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
});

function migrar(): Promise<{ codigo: number | null; salida: string }> {
  const proceso = spawn('node', ['scripts/migrate-prod.js'], {
    cwd: path.resolve(__dirname, '../..'),
    env: { ...process.env, PGDATABASE: base },
  });
  let salida = '';
  proceso.stdout.on('data', (texto) => (salida += texto));
  proceso.stderr.on('data', (texto) => (salida += texto));
  return new Promise((resolver) => proceso.on('close', (codigo) => resolver({ codigo, salida })));
}

/** Hasta que la migración espere a la operación en curso. */
async function esperarALaMigracion(): Promise<void> {
  const vigia = conexion(base);
  await vigia.connect();
  try {
    for (let i = 0; i < 200; i += 1) {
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

const aplicadas = async () =>
  (await api.query(`SELECT filename FROM infraestructura.schema_migrations ORDER BY 1`)).rows
    .map((fila) => String(fila.filename))
    .filter((nombre) => FALTANTES.test(nombre)).length;

const tocar = (tabla: string, columna: string) => `UPDATE ${tabla} SET ${columna} = ${columna}`;
const PERSONA = `INSERT INTO persona.persona (nombres) VALUES ('En curso')`;
const PRODUCTO = tocar('servicios_educativos.producto_educativo', 'descripcion');
const CLASE = tocar('servicios_educativos.clase_por_hora', 'motivo');
const CLASE_CURSO = tocar('servicios_educativos.clase_curso', 'fecha');
const VENTA = tocar('contabilidad.transaccion_venta', 'observaciones');

it.each([
  ['persona y luego producto', PERSONA, PRODUCTO],
  ['producto y luego persona', PRODUCTO, PERSONA],
  ['clase y luego venta', CLASE, VENTA],
  ['venta y luego clase', VENTA, CLASE],
  ['clase de curso y luego clase', CLASE_CURSO, CLASE],
])('aplica las que faltan sin trabar una operación a medias: %s', async (_nombre, primera, segunda) => {
  await api.query('BEGIN');
  await api.query(primera);
  const migracion = migrar();
  await esperarALaMigracion();
  await api.query(segunda);
  await api.query('COMMIT');
  expect(await migracion).toMatchObject({ codigo: 0 });
  expect(await aplicadas()).toBe(5);
  const otra = await migrar();
  expect([otra.codigo, /^RUN/m.test(otra.salida)]).toEqual([0, false]);
});

it('si no consigue el turno falla sin dejar nada a medias, y después se completa', async () => {
  await api.query('BEGIN');
  await api.query(VENTA);
  const fallida = await migrar();
  expect(fallida.codigo).toBe(1);
  expect(fallida.salida).toMatch(/RUN {2}044_/);
  expect(fallida.salida).not.toMatch(/OK {3}044_/);
  await api.query('COMMIT');
  expect(await aplicadas()).toBe(1);
  const { rows } = await api.query(`SELECT 1 FROM pg_trigger WHERE tgname LIKE 'trg_impedir_clase_repetida%'`);
  expect(rows).toEqual([]);
  expect((await migrar()).codigo).toBe(0);
  expect(await aplicadas()).toBe(5);
});
