/* eslint-disable no-console */
/**
 * Habilita el primer acceso de una instalación nueva.
 *
 * Las cuentas que siembran las migraciones nacen bloqueadas (migración 029): su clave
 * inicial es pública. Quien instala define BOOTSTRAP_ADMIN_USERNAME y
 * BOOTSTRAP_ADMIN_PASSWORD; la clave es temporal y la API obliga a cambiarla al entrar.
 *
 * Solo actúa si NINGÚN superusuario activo tiene una clave utilizable. En un sistema en
 * marcha no hace nada, aunque las variables queden puestas: no puede pisar una clave.
 *
 * Se ejecuta en cada arranque desde startup-db.js, o a mano: node scripts/bootstrap-admin.js
 */
const { loadProjectEnv } = require('./official-user-utils');
const { assertPasswordAllowed, createSecurePgClient, hashPassword, usesRetiredPassword } = require('./seed-security');

const BOOTSTRAP_LOCK_KEY = 187294663;
const USABLE_HASH = "(contrasena_hash LIKE 'scrypt$%' OR contrasena_hash ~* '^[a-f0-9]{64}$')";

async function bootstrapAdmin(client) {
  const username = String(process.env.BOOTSTRAP_ADMIN_USERNAME || '').trim();
  const password = String(process.env.BOOTSTRAP_ADMIN_PASSWORD || '');

  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock($1)', [BOOTSTRAP_LOCK_KEY]);
    const usable = await client.query(
      `SELECT contrasena_hash FROM persona.persona_usuario
        WHERE es_super_usuario AND LOWER(COALESCE(estado_registro, 'activo')) = 'activo' AND ${USABLE_HASH}`,
    );
    // La API rechaza las claves iniciales publicadas: una cuenta que aún la usa no puede entrar.
    if (usable.rows.some((account) => !usesRetiredPassword(account.contrasena_hash))) {
      await client.query('COMMIT');
      return 'sin-cambios';
    }

    if (!username || !password) {
      await client.query('COMMIT');
      console.warn(
        'AVISO: ningún administrador puede entrar todavía. Define BOOTSTRAP_ADMIN_USERNAME y ' +
          'BOOTSTRAP_ADMIN_PASSWORD (12 caracteres o más) y reinicia.',
      );
      return 'pendiente';
    }

    assertPasswordAllowed(password, 'BOOTSTRAP_ADMIN_PASSWORD');
    const updated = await client.query(
      `UPDATE persona.persona_usuario
          SET contrasena_hash = $2, debe_cambiar_contrasena = true
        WHERE LOWER(nombre_usuario) = LOWER($1) AND es_super_usuario
          AND LOWER(COALESCE(estado_registro, 'activo')) = 'activo'`,
      [username, hashPassword(password)],
    );
    if (updated.rowCount !== 1) {
      throw new Error('BOOTSTRAP_ADMIN_USERNAME no corresponde a un superusuario activo.');
    }
    await client.query('COMMIT');
    console.log('Primer acceso habilitado. La clave es temporal: se pedirá cambiarla al entrar.');
    return 'habilitado';
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function runBootstrapAdmin() {
  loadProjectEnv();
  const client = createSecurePgClient('cpa-bootstrap-admin');
  await client.connect();
  try {
    return await bootstrapAdmin(client);
  } finally {
    await client.end();
  }
}

module.exports = { runBootstrapAdmin };

if (require.main === module) {
  runBootstrapAdmin().catch((error) => {
    console.error('No se pudo habilitar el primer acceso.');
    console.error(error.message || error);
    process.exitCode = 1;
  });
}
