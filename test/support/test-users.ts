import { randomBytes } from 'crypto';
import { DataSource } from 'typeorm';
import { assertDisposableDatabase } from './disposable-database';

const { hashPassword } = require('../../scripts/seed-security') as { hashPassword(password: string): string };

export interface TestUser {
  id: string;
  username: string;
  password: string;
}

/** Usuario sintético en el rango 9901xx, con los roles indicados. Repetible. */
export async function createTestUser(
  dataSource: DataSource,
  id: number,
  roles: string[] = [],
  options: { superUser?: boolean } = {},
): Promise<TestUser> {
  assertDisposableDatabase();
  const username = `prueba.${id}`;
  const password = `Prueba-${randomBytes(12).toString('base64url')}`;
  await deleteTestUsers(dataSource, [id]);
  await dataSource.query(
    `INSERT INTO persona.persona (id_persona, nombres, apellidos, email, estado_registro)
     VALUES ($1, 'Usuario', 'Sintético', $2, 'Activo')`,
    [id, `${username}@example.invalid`],
  );
  await dataSource.query(
    `INSERT INTO persona.persona_usuario (id_persona, nombre_usuario, contrasena_hash, tipo_usuario, es_super_usuario)
     VALUES ($1, $2, $3, 'PRUEBA', $4)`,
    [id, username, hashPassword(password), options.superUser ?? false],
  );
  await dataSource.query(
    `INSERT INTO seguridad.usuario_rol (id_persona, id_rol)
     SELECT $1, id_rol FROM seguridad.rol WHERE codigo = ANY($2::text[])`,
    [id, roles],
  );
  return { id: String(id), username, password };
}

export async function deleteTestUsers(dataSource: DataSource, ids: number[]): Promise<void> {
  assertDisposableDatabase();
  for (const statement of [
    'DELETE FROM seguridad.sesion WHERE id_persona = ANY($1)',
    'DELETE FROM seguridad.usuario_token_accion WHERE id_persona = ANY($1)',
    'DELETE FROM seguridad.usuario_permiso WHERE id_persona = ANY($1)',
    'DELETE FROM seguridad.usuario_rol WHERE id_persona = ANY($1)',
    'DELETE FROM persona.persona_usuario WHERE id_persona = ANY($1)',
    'DELETE FROM persona.persona WHERE id_persona = ANY($1)',
  ]) {
    await dataSource.query(statement, [ids]);
  }
}
