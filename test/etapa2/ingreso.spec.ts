import { INestApplication } from '@nestjs/common';
import { randomBytes } from 'crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createTestApp } from '../support/test-app';
import { createTestUser, deleteTestUsers, TestUser } from '../support/test-users';

jest.setTimeout(60000);

const IDS = { tutor: 990401, direccion: 990402, nuevo: 990403 };

let app: INestApplication;
let db: DataSource;
const usuarios = {} as Record<keyof typeof IDS, TestUser>;

beforeAll(async () => {
  app = await createTestApp({ LOGIN_RATE_LIMIT_IP_MAX: '1000' });
  db = app.get(DataSource);
  usuarios.tutor = await createTestUser(db, IDS.tutor, ['TUTOR_DOCENTE']);
  usuarios.direccion = await createTestUser(db, IDS.direccion, ['DIRECCION']);
  await deleteTestUsers(db, [IDS.nuevo]);
  await db.query(`INSERT INTO persona.persona (id_persona, nombres) VALUES ($1, 'Nueva')`, [IDS.nuevo]);
});
afterAll(async () => {
  if (db?.isInitialized) await deleteTestUsers(db, Object.values(IDS));
  if (app) await app.close();
});

const entrar = (nombre_usuario: string, password: string) =>
  request(app.getHttpServer()).post('/api/auth/publicAuth/login').send({ nombre_usuario, password });
const con = (token: string) => ({ 'X-Session-Token': token });

it('ingreso, fallo y salida quedan anotados, sin lo que se escribió', async () => {
  const { username, password } = usuarios.tutor;
  await entrar(username, 'clave-equivocada-123');
  await entrar('nadie.conocido', 'clave-equivocada-456');
  const { body } = await entrar(username, password);
  expect(body.data.ficha).toEqual({ id_tutor: null, id_empleado: null });
  await request(app.getHttpServer()).post('/api/auth/privateAuth/logout').set(con(body.data.sessionToken));

  const filas = await db.query(
    `SELECT * FROM (SELECT * FROM seguridad.auditoria ORDER BY id_auditoria DESC LIMIT 4) u ORDER BY id_auditoria`,
  );
  expect(filas.map((f: Record<string, unknown>) => [f.accion, f.registro !== null])).toEqual([
    ['INGRESO_FALLIDO', true],
    ['INGRESO_FALLIDO', false],
    ['INGRESO', true],
    ['SALIDA', true],
  ]);
  expect(Number(filas[2].id_usuario)).toBe(IDS.tutor);
  const texto = JSON.stringify(filas);
  for (const secreto of ['clave-equivocada', 'nadie.conocido', password, body.data.sessionToken, 'TokenHash']) {
    expect(texto).not.toContain(secreto);
  }
});

it('quien recibe acceso entra con la clave temporal, la cambia y recién entonces trabaja', async () => {
  const direccion = (await entrar(usuarios.direccion.username, usuarios.direccion.password)).body.data.sessionToken;
  const alta = await request(app.getHttpServer())
    .post('/api/personas/acceso')
    .set(con(direccion))
    .send({ id_persona: IDS.nuevo, nombre_usuario: 'prueba.nuevo', roles: ['CAJERO'] });
  expect(alta.status).toBe(201);

  const { sessionToken } = (await entrar('prueba.nuevo', alta.body.data.clave_temporal)).body.data;
  const menu = () => request(app.getHttpServer()).get('/api/auth/privateAuth/menu').set(con(sessionToken));
  const antes = await menu();
  expect([antes.status, antes.body.error.code]).toEqual([403, 'CAMBIO_CLAVE_OBLIGATORIO']);
  const cambio = await request(app.getHttpServer())
    .post('/api/auth/privateAuth/change-password')
    .set(con(sessionToken))
    .send({
      current_password: alta.body.data.clave_temporal,
      new_password: `Prueba-${randomBytes(12).toString('base64url')}`,
    });
  expect(cambio.status).toBeLessThan(300);
  const despues = await menu();
  expect([despues.status, despues.body.data.inicio]).toEqual([200, 'caja']);
  expect(despues.body.data.permisos).toContain('CONTABILIDAD.VENTA_PRODUCTO.REGISTRAR');
});
