import 'reflect-metadata';
import { spawnSync } from 'child_process';
import path from 'path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';
import type { Response } from 'supertest';
import { DataSource } from 'typeorm';
import { assertDisposableDatabase } from '../support/disposable-database';

export type Fila = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** API completa sobre una base recién migrada y exclusiva de la suite. */
export interface Entorno {
  app: INestApplication;
  db: DataSource;
  llamar(metodo: Metodo, ruta: string, cuerpo?: unknown, opciones?: OpcionesLlamada): Promise<Response>;
  /** `llamar` que exige un 2xx y devuelve `data`. */
  ok(metodo: Metodo, ruta: string, cuerpo?: unknown, opciones?: OpcionesLlamada): Promise<Fila>;
  /** Lo que imprimió la migración, avisos incluidos. */
  migracion: string;
  sql(consulta: string, parametros?: unknown[]): Promise<Fila[]>;
  cerrar(): Promise<void>;
}

type Metodo = 'get' | 'post' | 'put' | 'patch' | 'delete';
interface OpcionesLlamada {
  clave?: string;
  usuario?: number | null;
}

interface OpcionesEntorno {
  /** Consulta los permisos sembrados en la base en vez de concederlos todos. */
  permisosReales?: boolean;
  /** El CRUD responde sin escribir: para recorrer rutas sin preparar datos. */
  sinEscribir?: boolean;
  /** Se ejecuta sobre la base vacía, antes de migrar: sirve para partir de una versión anterior. */
  preparar?: (cliente: Client) => Promise<void>;
}

const RAIZ = path.resolve(__dirname, '../..');

function conexion(database: string) {
  return {
    host: process.env.PGHOST,
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER,
    password: process.env.PGPASSWORD,
    database,
  };
}

async function administrar(sentencia: string): Promise<void> {
  const cliente = new Client(conexion(process.env.PGDATABASE_ADMIN || 'postgres'));
  await cliente.connect();
  try {
    await cliente.query(sentencia);
  } finally {
    await cliente.end();
  }
}

/**
 * Crea una base desechable, le aplica todas las migraciones y levanta la API sobre ella.
 *
 * Si no hay PostgreSQL la suite falla: una prueba de dinero omitida en silencio es peor que
 * ninguna. La sesión se simula (el token es el id de persona) porque aquí se prueba
 * contabilidad, no el inicio de sesión.
 */
export async function crearEntorno(nombre: string, opciones: OpcionesEntorno = {}): Promise<Entorno> {
  const base = `cpa_desechable_${nombre}_${process.pid}`;
  assertDisposableDatabase({ ...process.env, PGDATABASE: base });
  await administrar(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
  await administrar(`CREATE DATABASE ${base}`);
  try {
    if (opciones.preparar) {
      const cliente = new Client({ ...conexion(base), application_name: 'preparar' });
      await cliente.connect();
      await opciones.preparar(cliente).finally(() => cliente.end());
    }
    return await levantar(base, opciones);
  } catch (error) {
    await administrar(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
    throw error;
  }
}

async function levantar(base: string, opcionesEntorno: OpcionesEntorno): Promise<Entorno> {
  Object.assign(process.env, {
    PGDATABASE: base,
    DATABASE_URL: '',
    AUTH_REQUIRED: 'true',
    RATE_LIMIT_MAX: '100000',
    PUBLIC_RATE_LIMIT_MAX: '100000',
    // Los límites de espera cuidan la API en uso. Aquí, con la máquina cargada, harían pasar su lentitud por un choque.
    DB_POOL_ACQUIRE_MS: '60000',
    DB_STATEMENT_TIMEOUT_MS: '60000',
    DB_QUERY_TIMEOUT_MS: '70000',
    SMOKE_DRY_RUN_CRUD_WRITES: String(opcionesEntorno.sinEscribir ?? false),
  });
  const migrado = spawnSync('node', ['scripts/migrate-prod.js'], { cwd: RAIZ, env: process.env, encoding: 'utf8' });
  const migracion = `${migrado.stdout}${migrado.stderr}`;
  if (migrado.status !== 0) throw new Error(`La migración falló:\n${migracion}`);

  // Se importan aquí para que lean la configuración ya apuntada a la base desechable.
  const { AppModule } = await import('../../src/app.module');
  const { configureApplication } = await import('../../src/app.setup');
  const { PermissionService } = await import('../../src/common/services/permission.service');
  const { OpaqueSessionService } = await import('../../src/common/services/opaque-session.service');

  const constructor = Test.createTestingModule({ imports: [AppModule] });
  if (!opcionesEntorno.permisosReales) {
    constructor.overrideProvider(PermissionService).useValue({ hasPermission: async () => true });
  }
  const modulo = await constructor
    .overrideProvider(OpaqueSessionService)
    .useValue({
      getUserFromSessionToken: async (token: string) => ({
        id_persona: token,
        idPersona: token,
        nombre_usuario: `prueba-${token}`,
        es_super_usuario: !opcionesEntorno.permisosReales,
      }),
    })
    .compile();
  const app = modulo.createNestApplication({ logger: false, bodyParser: false });
  configureApplication(app);
  // Un único puerto: supertest abre uno por llamada si la API no está escuchando.
  await app.listen(0, '127.0.0.1');
  const db = app.get(DataSource);
  const [usuario] = (await db.query(
    `INSERT INTO persona.persona (nombres, apellidos) VALUES ('Persona', 'Caja') RETURNING id_persona`,
  )) as Fila[];

  const llamar: Entorno['llamar'] = (metodo, ruta, cuerpo, opciones = {}) => {
    let llamada = request(app.getHttpServer())[metodo](`/api/${ruta}`);
    if (opciones.usuario !== null) {
      llamada = llamada.set('X-Session-Token', String(opciones.usuario ?? usuario.id_persona));
    }
    if (opciones.clave) llamada = llamada.set('Idempotency-Key', opciones.clave);
    return cuerpo === undefined ? llamada : llamada.send(cuerpo as object);
  };

  return {
    app,
    db,
    llamar,
    ok: async (metodo, ruta, cuerpo, opciones) => {
      const respuesta = await llamar(metodo, ruta, cuerpo, opciones);
      if (respuesta.status >= 300) {
        throw new Error(`${metodo} ${ruta} respondió ${respuesta.status}: ${JSON.stringify(respuesta.body)}`);
      }
      return respuesta.body.data;
    },
    migracion,
    sql: (consulta, parametros) => db.query(consulta, parametros),
    cerrar: async () => {
      await app.close();
      await administrar(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
    },
  };
}
