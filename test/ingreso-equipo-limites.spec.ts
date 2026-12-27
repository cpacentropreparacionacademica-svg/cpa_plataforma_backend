import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createTestApp } from './support/test-app';
import { createTestUser, deleteTestUsers, TestUser } from './support/test-users';

const ANA = 990311;
const inventada = (i: number) => `${String(i).padStart(32, 'a')}.${'b'.repeat(64)}`;

describe('Límites del ingreso por equipo', () => {
  let app: INestApplication;
  let db: DataSource;
  let ana: TestUser;
  const entrar = (ip: string, credencial: string) =>
    request(app.getHttpServer())
      .post('/api/auth/publicAuth/login-equipo')
      .set('X-Forwarded-For', `${ip}, 172.18.0.1`)
      .send({ credencial });

  beforeAll(async () => {
    app = await createTestApp({ TRUST_PROXY: '2', LOGIN_RATE_LIMIT_MAX: '3', LOGIN_RATE_LIMIT_IP_MAX: '6' });
    db = app.get(DataSource);
    ana = await createTestUser(db, ANA, ['TUTOR_DOCENTE']);
  }, 60000);
  afterAll(async () => {
    process.env.TRUST_PROXY = 'false';
    if (db?.isInitialized) await deleteTestUsers(db, [ANA]);
    if (app) await app.close();
  });

  it('probar credenciales al azar agota la conexión, y el dueño del equipo sigue entrando desde ella', async () => {
    const login = await request(app.getHttpServer())
      .post('/api/auth/publicAuth/login')
      .set('X-Forwarded-For', '203.0.113.9, 172.18.0.1')
      .send({ nombre_usuario: ana.username, password: ana.password });
    const { body } = await request(app.getHttpServer())
      .post('/api/auth/privateAuth/equipos')
      .set('X-Session-Token', login.body.data.sessionToken)
      .send({ nombre: 'iPhone' });
    const estados = [];
    for (let i = 0; i < 7; i += 1) estados.push((await entrar('203.0.113.7', inventada(i))).status);
    expect(estados).toEqual([401, 401, 401, 401, 401, 401, 429]);
    const conClave = await request(app.getHttpServer())
      .post('/api/auth/publicAuth/login')
      .set('X-Forwarded-For', '203.0.113.7, 172.18.0.1')
      .send({ nombre_usuario: ana.username, password: ana.password });
    expect(conClave.status).toBe(429);
    expect((await entrar('203.0.113.7', body.data.credencial)).status).toBe(201);
  });

  it('insistir con lo mismo se frena por equipo', async () => {
    const estados = [];
    for (let i = 0; i < 4; i += 1) estados.push((await entrar('203.0.113.8', inventada(99))).status);
    expect(estados).toEqual([401, 401, 401, 429]);
  });
});
