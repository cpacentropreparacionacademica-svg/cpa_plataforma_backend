import { spawn } from 'child_process';
import path from 'path';
import { Client } from 'pg';
import { migrarHastaAntesDe } from '../etapa2/migraciones-anteriores';
import { assertDisposableDatabase } from '../support/disposable-database';

jest.setTimeout(240000);

/** La gestión contable se instala con la versión anterior atendiendo. */
const base = `cpa_desechable_gestion_marcha_${process.pid}`;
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
  await migrarHastaAntesDe(api, '080');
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
const ASIENTO = `INSERT INTO contabilidad.transaccion (fecha_transaccion, tipo_transaccion, glosa) VALUES (CURRENT_DATE, 'GENERAL', 'En curso')`;
const CLASE = `UPDATE servicios_educativos.clase_por_hora SET motivo = motivo`;
const PERIODO = `UPDATE contabilidad.periodo_contable SET codigo = codigo`;
const CUENTA = `UPDATE contabilidad.configuracion_cuenta_operativa SET descripcion = descripcion`;

it.each([
  ['persona y luego asiento', PERSONA, ASIENTO],
  ['asiento y luego persona', ASIENTO, PERSONA],
  ['clase y luego asiento', CLASE, ASIENTO],
  ['asiento y luego clase', ASIENTO, CLASE],
  ['periodo y luego persona', PERIODO, PERSONA],
  ['persona y luego periodo', PERSONA, PERIODO],
  ['cuenta operativa y luego persona', CUENTA, PERSONA],
])('no se traba con una operación a medias: %s', async (_nombre, primera, segunda) => {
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
});
