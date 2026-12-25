import 'reflect-metadata';
import { execFileSync } from 'child_process';
import path from 'path';
import { ClassSerializerInterceptor, INestApplication, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import request from 'supertest';
import type { Response } from 'supertest';
import { DataSource } from 'typeorm';
import { assertSmokeTargetIsLocal } from '../smoke-db-guard';

export type Fila = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** API completa sobre una base recién migrada y exclusiva de la suite. */
export interface Entorno {
  app: INestApplication;
  db: DataSource;
  llamar(metodo: Metodo, ruta: string, cuerpo?: unknown, opciones?: OpcionesLlamada): Promise<Response>;
  /** `llamar` que exige un 2xx y devuelve `data`. */
  ok(metodo: Metodo, ruta: string, cuerpo?: unknown, opciones?: OpcionesLlamada): Promise<Fila>;
  sql(consulta: string, parametros?: unknown[]): Promise<Fila[]>;
  cerrar(): Promise<void>;
}

type Metodo = 'get' | 'post' | 'put' | 'patch';
interface OpcionesLlamada {
  clave?: string;
  usuario?: number | null;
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
export async function crearEntorno(nombre: string): Promise<Entorno> {
  assertSmokeTargetIsLocal(`La suite ${nombre}`);
  const base = `cpa_prueba_${nombre}_${process.pid}`;
  await administrar(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
  await administrar(`CREATE DATABASE ${base}`);
  try {
    return await levantar(base);
  } catch (error) {
    await administrar(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
    throw error;
  }
}

async function levantar(base: string): Promise<Entorno> {
  Object.assign(process.env, {
    PGDATABASE: base,
    DATABASE_URL: '',
    AUTH_REQUIRED: 'true',
    RATE_LIMIT_MAX: '100000',
    SMOKE_DRY_RUN_CRUD_WRITES: 'false',
  });
  execFileSync('node', ['scripts/migrate-prod.js'], { cwd: RAIZ, env: process.env, stdio: 'pipe' });

  // Se importan aquí para que lean la configuración ya apuntada a la base desechable.
  const { AppModule } = await import('../../src/app.module');
  const { AllExceptionsFilter } = await import('../../src/common/filters/all-exceptions.filter');
  const { ResponseEnvelopeInterceptor } = await import('../../src/common/interceptors/response-envelope.interceptor');
  const { PermissionService } = await import('../../src/common/services/permission.service');
  const { OpaqueSessionService } = await import('../../src/common/services/opaque-session.service');

  const modulo = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PermissionService)
    .useValue({ hasPermission: async () => true })
    .overrideProvider(OpaqueSessionService)
    .useValue({
      getUserFromSessionToken: async (token: string) => ({
        id_persona: token,
        idPersona: token,
        nombre_usuario: `prueba-${token}`,
        es_super_usuario: true,
      }),
    })
    .compile();
  const app = modulo.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new ClassSerializerInterceptor(app.get(Reflector)), new ResponseEnvelopeInterceptor());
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
    sql: (consulta, parametros) => db.query(consulta, parametros),
    cerrar: async () => {
      await app.close();
      await administrar(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
    },
  };
}
