import { randomBytes } from 'crypto';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import type { AppModule as AppModuleType } from '../../src/app.module';
import { configureApplication } from '../../src/app.setup';
import { assertDisposableDatabase } from './disposable-database';

const { hashPassword } = require('../../scripts/seed-security') as { hashPassword(password: string): string };

export const TEST_ORIGIN = 'http://localhost:5173';

/** Levanta la aplicación con la misma configuración HTTP que producción. */
export async function createTestApp(environment: Record<string, string> = {}): Promise<INestApplication> {
  assertDisposableDatabase();
  Object.assign(process.env, {
    AUTH_REQUIRED: 'true',
    ENABLE_PUBLIC_SIGNUP: 'false',
    SWAGGER_ENABLED: 'false',
    DB_LOGGING: 'false',
    RATE_LIMIT_MAX: '10000',
    PUBLIC_RATE_LIMIT_MAX: '10000',
    ...environment,
  });
  // ConfigModule lee el entorno al cargar el archivo, así que se importa con las variables ya puestas.
  const { AppModule } = require('../../src/app.module') as { AppModule: typeof AppModuleType };
  const fixture = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = fixture.createNestApplication({ bodyParser: false });
  configureApplication(app);
  // Si no está escuchando, supertest abre un puerto nuevo por petición y, con miles de
  // peticiones por suite, alguna conexión se pierde al azar.
  await app.listen(0, '127.0.0.1');
  return app;
}

/**
 * Las cuentas que siembran las migraciones nacen bloqueadas. Las suites que las usan les
 * ponen aquí una clave aleatoria, válida solo en la base desechable de esta ejecución.
 */
export async function setSeedUserPassword(dataSource: DataSource, username: string): Promise<string> {
  assertDisposableDatabase();
  const password = `Prueba-${randomBytes(12).toString('base64url')}`;
  await dataSource.query(
    `UPDATE persona.persona_usuario
        SET contrasena_hash = $2, debe_cambiar_contrasena = false, estado_registro = 'Activo'
      WHERE nombre_usuario = $1`,
    [username, hashPassword(password)],
  );
  return password;
}
