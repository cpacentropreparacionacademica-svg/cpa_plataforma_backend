import { spawn } from 'child_process';
import path from 'path';
import { Client } from 'pg';
import { assertDisposableDatabase } from '../support/disposable-database';
import { migrarHastaAntesDe } from './migraciones-anteriores';

jest.setTimeout(240000);

const base = `cpa_desechable_en_marcha_${process.pid}`;
const conexion = (database: string) => new Client({ database });

async function administrar(sentencia: string): Promise<void> {
  const cliente = conexion(process.env.PGDATABASE_ADMIN || 'postgres');
  await cliente.connect();
  await cliente.query(sentencia).finally(() => cliente.end());
}

beforeEach(async () => {
  assertDisposableDatabase({ ...process.env, PGDATABASE: base });
  await administrar(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
  await administrar(`CREATE DATABASE ${base}`);
});
afterEach(() => administrar(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`));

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

const PERSONA = `INSERT INTO persona.persona (nombres) VALUES ('En curso')`;
const SUCURSAL = `INSERT INTO infraestructura.sucursal (codigo, nombre) VALUES ('EN-CURSO', 'x')`;
const CUENTA = `UPDATE contabilidad.cuenta SET nombre_cuenta = nombre_cuenta WHERE id_cuenta = (SELECT min(id_cuenta) FROM contabilidad.cuenta)`;

/** Una operación a medias que toca dos tablas, en los dos órdenes posibles. */
it.each([
  ['persona y luego cuenta', PERSONA, CUENTA],
  ['cuenta y luego persona', CUENTA, PERSONA],
  ['sucursal y luego persona', SUCURSAL, PERSONA],
])('se migra con la API trabajando: %s', async (_nombre, primera, segunda) => {
  const persona = conexion(base);
  await persona.connect();
  try {
    await migrarHastaAntesDe(persona, '050');
    await persona.query('BEGIN');
    await persona.query(primera);
    const migracion = migrar();
    // Hasta que la migración esté esperando a esta operación.
    const vigia = conexion(base);
    await vigia.connect();
    for (let i = 0; i < 100; i += 1) {
      const { rows } = await vigia.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = 'cpa-schema-migrator' AND wait_event_type = 'Lock'`);
      if (rows.length) break;
      await new Promise((seguir) => setTimeout(seguir, 50));
    }
    await vigia.end();
    await persona.query(segunda);
    await persona.query('COMMIT');
    expect(await migracion).toMatchObject({ codigo: 0 });
  } finally {
    await persona.end();
  }
});
