/* eslint-disable no-console */
/**
 * Empieza el sistema de cero: solo quedan los datos de arranque y los 3 usuarios centrales.
 *
 * No borra nada. Arma una base nueva con las migraciones, le copia las claves actuales
 * de los 3 usuarios y la pone en el lugar de la actual, que se conserva renombrada
 * (`<base>_antes_<fecha>`). Volver atrás es devolverles el nombre.
 *
 *   node scripts/reiniciar-de-cero.js                        solo muestra qué pasaría
 *   node scripts/reiniciar-de-cero.js --ejecutar=<base>      lo hace (con la API detenida)
 */
const path = require('path');
const { spawn } = require('child_process');
const { loadProjectEnv } = require('./official-user-utils');
const { createSecurePgClient } = require('./seed-security');

const USUARIOS = ['pablo.admin', 'maria.contador', 'katia.admin'];

/** Lo que más pesa al decidir: cuánto se deja atrás. */
const RECUENTOS = {
  personas: 'persona.persona',
  usuarios: 'persona.persona_usuario',
  asientos: 'contabilidad.transaccion',
  cuentas: 'contabilidad.cuenta',
  aulas_y_espacios: 'infraestructura.espacio',
};

/** `createSecurePgClient` toma la base de PGDATABASE. */
async function conBase(base, trabajo) {
  const anterior = process.env.PGDATABASE;
  process.env.PGDATABASE = base;
  const client = createSecurePgClient('cpa-reinicio');
  process.env.PGDATABASE = anterior;
  await client.connect();
  try {
    return await trabajo(client);
  } finally {
    await client.end();
  }
}

async function leerUsuarios(client) {
  const { rows } = await client.query(
    `SELECT u.nombre_usuario, u.contrasena_hash, u.debe_cambiar_contrasena,
            p.nombres, p.apellidos, p.email, p.telefono
       FROM persona.persona_usuario u JOIN persona.persona p USING (id_persona)
      WHERE LOWER(u.nombre_usuario) = ANY ($1)`,
    [USUARIOS],
  );
  const faltan = USUARIOS.filter((nombre) => !rows.some((fila) => fila.nombre_usuario.toLowerCase() === nombre));
  if (faltan.length) throw new Error(`Faltan usuarios centrales en la base actual: ${faltan.join(', ')}. No se hace nada.`);
  return rows;
}

async function contar(client) {
  const resultado = {};
  for (const [nombre, tabla] of Object.entries(RECUENTOS)) {
    const { rows } = await client.query(`SELECT COUNT(*)::int AS total FROM ${tabla}`);
    resultado[nombre] = rows[0].total;
  }
  return resultado;
}

function prepararBase(base) {
  return new Promise((resolve, reject) => {
    const hijo = spawn(process.execPath, [path.join(__dirname, 'startup-db.js')], {
      stdio: 'inherit',
      cwd: path.resolve(__dirname, '..'),
      // Sin credenciales de primer acceso: las claves salen de la base actual.
      env: { ...process.env, PGDATABASE: base, BOOTSTRAP_ADMIN_USERNAME: '', BOOTSTRAP_ADMIN_PASSWORD: '', MIGRATE_ON_START: 'true' },
    });
    hijo.on('error', reject);
    hijo.on('exit', (codigo) => (codigo === 0 ? resolve() : reject(new Error(`La base nueva no se pudo preparar (código ${codigo}).`))));
  });
}

/**
 * La migración 011 siembra el balance de mayo 2026, y quien empieza de cero no lo quiere.
 * Los candados contables impiden borrar un asiento; aquí se apartan porque la base es
 * nueva y todavía no la usa nadie.
 */
async function quitarAperturaSembrada(client) {
  const tablas = ['contabilidad.transaccion_movimiento_cuenta', 'contabilidad.transaccion'];
  await client.query('BEGIN');
  try {
    for (const tabla of tablas) await client.query(`ALTER TABLE ${tabla} DISABLE TRIGGER USER`);
    for (const tabla of tablas) {
      await client.query(
        `DELETE FROM ${tabla} WHERE id_transaccion IN
           (SELECT id_transaccion FROM contabilidad.transaccion WHERE sub_tipo_transaccion = 'BALANCE_APERTURA_MAY26')`,
      );
    }
    for (const tabla of tablas) await client.query(`ALTER TABLE ${tabla} ENABLE TRIGGER USER`);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function copiarUsuarios(client, usuarios) {
  await client.query('BEGIN');
  try {
    for (const usuario of usuarios) {
      const { rows } = await client.query(
        `UPDATE persona.persona_usuario
            SET contrasena_hash = $2, debe_cambiar_contrasena = $3
          WHERE LOWER(nombre_usuario) = LOWER($1) RETURNING id_persona`,
        [usuario.nombre_usuario, usuario.contrasena_hash, usuario.debe_cambiar_contrasena],
      );
      if (rows.length !== 1) throw new Error(`La base nueva no trae a ${usuario.nombre_usuario}.`);
      await client.query(
        `UPDATE persona.persona SET nombres = $2, apellidos = $3, email = $4, telefono = $5 WHERE id_persona = $1`,
        [rows[0].id_persona, usuario.nombres, usuario.apellidos, usuario.email, usuario.telefono],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/** Los dos renombres van en una transacción: o cambia todo o no cambia nada. */
async function intercambiar(client, base, nueva, antes) {
  await client.query('BEGIN');
  try {
    await client.query(`ALTER DATABASE "${base}" RENAME TO "${antes}"`);
    await client.query(`ALTER DATABASE "${nueva}" RENAME TO "${base}"`);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '55006') throw new Error('Hay conexiones abiertas a la base. Detén la API y vuelve a intentar.');
    throw error;
  }
}

async function main() {
  loadProjectEnv();
  const base = String(process.env.PGDATABASE || '').trim();
  if (!/^[a-z_][a-z0-9_]{0,30}$/i.test(base)) throw new Error('PGDATABASE no está definida o no es un nombre simple.');

  const { usuarios, actual } = await conBase(base, async (client) => ({
    usuarios: await leerUsuarios(client),
    actual: await contar(client),
  }));
  console.log(`Base actual "${base}":`, actual);
  console.log('Se conservan las claves de:', usuarios.map((u) => u.nombre_usuario).join(', '));

  const pedido = process.argv.find((arg) => arg.startsWith('--ejecutar='))?.split('=')[1];
  if (pedido !== base) {
    console.log(`\nNo se cambió nada. Para hacerlo, detén la API y ejecuta con --ejecutar=${base}`);
    return;
  }

  const sello = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  const nueva = `${base}_nueva_${sello}`;
  const antes = `${base}_antes_${sello}`;

  await conBase('postgres', (client) => client.query(`CREATE DATABASE "${nueva}"`));
  await prepararBase(nueva);
  const limpia = await conBase(nueva, async (client) => {
    await quitarAperturaSembrada(client);
    await copiarUsuarios(client, usuarios);
    return contar(client);
  });
  await conBase('postgres', (client) => intercambiar(client, base, nueva, antes));

  console.log(`\nListo. "${base}" quedó de cero:`, limpia);
  console.log(`Lo anterior quedó completo en la base "${antes}". Ya puedes encender la API.`);
}

main().catch((error) => {
  console.error('No se pudo reiniciar el sistema.');
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
