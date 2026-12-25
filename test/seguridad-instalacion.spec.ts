import { execFileSync, spawn } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { Client } from 'pg';
import { RETIRED_PASSWORD_HASHES } from '../src/common/security/password-policy';
import { assertDisposableDatabase } from './support/disposable-database';

const seedSecurity = require('../scripts/seed-security') as {
  RETIRED_PASSWORD_HASHES: string[];
  hashPassword(password: string): string;
};

const ROOT = path.resolve(__dirname, '..');
const MIGRATIONS = path.join(ROOT, 'docs', 'db', 'migrations');
const randomPassword = (): string => `Prueba-${randomBytes(12).toString('base64url')}`;
const SEED_USERS = ['katia.admin', 'maria.contador', 'pablo.admin'];

type Account = { nombre_usuario: string; contrasena_hash: string; debe_cambiar_contrasena?: boolean };

async function withDatabase(
  suffix: string,
  body: (client: Client, env: NodeJS.ProcessEnv) => Promise<void>,
): Promise<void> {
  assertDisposableDatabase();
  const name = `cpa_test_${suffix}_${randomBytes(4).toString('hex')}`;
  const admin = new Client({ database: 'postgres' });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const client = new Client({ database: name });
  try {
    await client.connect();
    await body(client, { ...process.env, PGDATABASE: name });
  } finally {
    await client.end();
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
  }
}

/** Mismo proceso que ejecuta el contenedor al arrancar. */
function startup(env: NodeJS.ProcessEnv, extra: Record<string, string> = {}): string {
  return execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'startup-db.js')], {
    env: { ...env, ...extra },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** Deja la base como un entorno que todavía no recibió la migración 029. */
async function migrateBefore029(client: Client): Promise<void> {
  await client.query('CREATE SCHEMA infraestructura');
  await client.query(
    `CREATE TABLE infraestructura.schema_migrations
       (id bigserial PRIMARY KEY, filename text NOT NULL UNIQUE, checksum text NOT NULL, executed_at timestamptz NOT NULL DEFAULT now())`,
  );
  for (const file of readdirSync(MIGRATIONS)
    .filter((item) => item.endsWith('.sql') && item < '029')
    .sort()) {
    const sql = readFileSync(path.join(MIGRATIONS, file), 'utf8');
    await client.query(sql);
    await client.query('INSERT INTO infraestructura.schema_migrations (filename, checksum) VALUES ($1, $2)', [
      file,
      createHash('sha256').update(sql).digest('hex'),
    ]);
  }
  await client.query('RESET ALL');
}

const accounts = async (client: Client): Promise<Account[]> =>
  (
    await client.query('SELECT * FROM persona.persona_usuario WHERE nombre_usuario = ANY($1) ORDER BY nombre_usuario', [
      SEED_USERS,
    ])
  ).rows;

const openSession = (client: Client, idPersona: number) =>
  client.query(`INSERT INTO seguridad.sesion (id_persona, tipo_login) VALUES ($1, 'PASSWORD')`, [idPersona]);

const openSessions = async (client: Client): Promise<number> =>
  Number((await client.query('SELECT count(*) FROM seguridad.sesion WHERE esta_activa')).rows[0].count);

describe('Instalación y actualización de las cuentas de acceso', () => {
  it('una instalación nueva nace bloqueada y se habilita solo con la clave de quien instala', async () => {
    await withDatabase('nueva', async (client, env) => {
      startup(env);
      const created = await accounts(client);
      expect(created.map((account) => account.nombre_usuario)).toEqual(SEED_USERS);
      for (const account of created) expect(account.contrasena_hash).toBe('bloqueada:clave-inicial');

      const variables = {
        BOOTSTRAP_ADMIN_USERNAME: 'pablo.admin',
        BOOTSTRAP_ADMIN_PASSWORD: randomPassword(),
      };
      expect(() => startup(env, { ...variables, BOOTSTRAP_ADMIN_PASSWORD: 'corta' })).toThrow();
      startup(env, variables);
      const [katia, maria, pablo] = await accounts(client);
      expect(pablo.contrasena_hash).toMatch(/^scrypt\$/);
      expect(pablo.debe_cambiar_contrasena).toBe(true);
      expect([katia, maria].every((account) => account.contrasena_hash.startsWith('bloqueada:'))).toBe(true);

      // Con las variables todavía puestas, un reinicio no vuelve a tocar la clave.
      startup(env, { ...variables, BOOTSTRAP_ADMIN_PASSWORD: randomPassword() });
      expect((await accounts(client))[2].contrasena_hash).toBe(pablo.contrasena_hash);
    });
  }, 60000);

  it('en un entorno con claves ya rotadas no cambia claves, estado ni sesiones, tampoco al redesplegar', async () => {
    await withDatabase('viva', async (client, env) => {
      await migrateBefore029(client);
      for (const username of SEED_USERS) {
        await client.query('UPDATE persona.persona_usuario SET contrasena_hash = $2 WHERE nombre_usuario = $1', [
          username,
          seedSecurity.hashPassword(randomPassword()),
        ]);
      }
      await openSession(client, 900001);
      const before = await accounts(client);

      const variables = { BOOTSTRAP_ADMIN_USERNAME: 'pablo.admin', BOOTSTRAP_ADMIN_PASSWORD: randomPassword() };
      for (let deploy = 0; deploy < 3; deploy += 1) startup(env, variables);

      expect(await accounts(client)).toEqual(before.map((account) => ({ ...account, debe_cambiar_contrasena: false })));
      expect(await openSessions(client)).toBe(1);
    });
  }, 60000);

  it('una cuenta que conservaba la clave inicial queda bloqueada y sin sesiones; una desactivada, sin sesiones', async () => {
    await withDatabase('previa', async (client, env) => {
      await migrateBefore029(client);
      await client.query(
        `UPDATE persona.persona_usuario SET contrasena_hash = $1, estado_registro = 'Inactivo' WHERE nombre_usuario = 'maria.contador'`,
        [seedSecurity.hashPassword(randomPassword())],
      );
      await openSession(client, 900001);
      await openSession(client, 900002);
      startup(env);
      const [katia, maria, pablo] = await accounts(client);
      expect(katia.contrasena_hash).toBe('bloqueada:clave-inicial');
      expect(pablo.contrasena_hash).toBe('bloqueada:clave-inicial');
      expect(maria.contrasena_hash).toMatch(/^scrypt\$/);
      expect(await openSessions(client)).toBe(0);
    });
  }, 60000);

  it('una clave inicial que ya pasó a scrypt se detecta antes de desplegar y no estorba la recuperación', async () => {
    await withDatabase('usada', async (client, env) => {
      await migrateBefore029(client);
      const source = readFileSync(path.join(MIGRATIONS, '009_patch_usuarios_reales_katia_y_login_usuario.sql'), 'utf8');
      const initial = source
        .split(/\s+/)
        .find((word) => RETIRED_PASSWORD_HASHES.has(createHash('sha256').update(word).digest('hex')));
      const setPassword = (username: string, password: string) =>
        client.query('UPDATE persona.persona_usuario SET contrasena_hash = $2 WHERE nombre_usuario = $1', [
          username,
          seedSecurity.hashPassword(password),
        ]);
      await setPassword('pablo.admin', String(initial));
      await setPassword('katia.admin', randomPassword());
      const rotate = (extra: Record<string, string> = {}) =>
        execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'rotate-legacy-credentials.js')], {
          env: { ...env, ...extra },
          encoding: 'utf8',
        });
      expect(rotate()).toMatch(/pablo\.admin/);
      expect(rotate()).not.toMatch(/katia\.admin/);
      // Rotar también tiene que funcionar antes de la migración 029.
      rotate({ ROTATE_USERNAME: 'maria.contador', ROTATE_PASSWORD: randomPassword() });
      expect(rotate()).not.toMatch(/maria\.contador/);

      await client.query(
        "UPDATE persona.persona_usuario SET estado_registro = 'Inactivo' WHERE nombre_usuario = 'katia.admin'",
      );
      const before = (await accounts(client))[2].contrasena_hash;
      startup(env, { BOOTSTRAP_ADMIN_USERNAME: 'pablo.admin', BOOTSTRAP_ADMIN_PASSWORD: randomPassword() });
      const pablo = (await accounts(client))[2];
      expect(pablo.contrasena_hash).not.toBe(before);
      expect(pablo.debe_cambiar_contrasena).toBe(true);
    });
  }, 60000);

  it('la migración 029 espera a un ingreso en curso sin interbloquearse', async () => {
    await withDatabase('ingreso', async (client, env) => {
      await migrateBefore029(client);
      // Un ingreso ya escribió en `sesion` y todavía no comprobó la clave foránea del usuario.
      await client.query('BEGIN');
      await client.query('LOCK TABLE seguridad.sesion IN ROW EXCLUSIVE MODE');
      const migration = new Promise<number | null>((resolve) =>
        spawn(process.execPath, [path.join(ROOT, 'scripts', 'migrate-prod.js')], { env, stdio: 'ignore' }).on(
          'exit',
          resolve,
        ),
      );
      const waiting = `SELECT 1 FROM pg_locks WHERE NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
      while ((await client.query(waiting)).rowCount === 0) await new Promise((resolve) => setTimeout(resolve, 50));
      await openSession(client, 900001);
      await client.query('COMMIT');
      expect(await migration).toBe(0);
    });
  }, 60000);

  it('la lista de claves dadas de baja es la misma en la API, los scripts y la migración', () => {
    const migration = readFileSync(path.join(MIGRATIONS, '029_acceso_seguro_usuarios.sql'), 'utf8');
    const inMigration = migration.match(/[a-f0-9]{64}/g) ?? [];
    expect([...RETIRED_PASSWORD_HASHES].sort()).toEqual([...seedSecurity.RETIRED_PASSWORD_HASHES].sort());
    expect([...RETIRED_PASSWORD_HASHES].sort()).toEqual([...inMigration].sort());
  });
});

describe('Freno de bases no desechables', () => {
  const valid = { PGHOST: '127.0.0.1', PGDATABASE: 'cpa_test', PGUSER: 'u', PGPASSWORD: 'p' };

  it.each(['cpa_test', 'cpa_ci', 'test_etapa0', 'cpa_desechable_2'])('acepta %s en local', (PGDATABASE) => {
    expect(() => assertDisposableDatabase({ ...valid, PGDATABASE })).not.toThrow();
  });

  it.each([
    ['un túnel a la base real', { PGDATABASE: 'cpa_platform' }],
    ['un servidor remoto', { PGHOST: 'db.example.invalid' }],
    ['el servicio interno del despliegue', { PGHOST: 'postgres' }],
    ['un nombre que solo contiene las letras', { PGDATABASE: 'contestaciones' }],
    ['una configuración ausente', { PGHOST: '' }],
  ])('rechaza %s', (_case, override) => {
    expect(() => assertDisposableDatabase({ ...valid, ...override, SMOKE_ALLOW_REMOTE_DB: 'true' })).toThrow();
  });
});
