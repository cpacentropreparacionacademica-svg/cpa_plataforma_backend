import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { celular, SITIO } from './support/llave-simulada';
import { createTestApp } from './support/test-app';

describe('Límites de la llave', () => {
  let app: INestApplication;
  afterAll(() => app?.close());

  it('probar llaves inventadas agota la conexión', async () => {
    app = await createTestApp({ ...SITIO, LOGIN_RATE_LIMIT_MAX: '3', LOGIN_RATE_LIMIT_IP_MAX: '6' });
    const http = () => request(app.getHttpServer());
    const estados = [];
    for (let i = 0; i < 7; i += 1) {
      const { challenge } = (await http().post('/api/auth/publicAuth/login-llave/opciones').send({})).body.data;
      const r = await http()
        .post('/api/auth/publicAuth/login-llave')
        .send({ respuesta: celular().firmar(challenge) });
      estados.push(r.status);
    }
    expect(estados).toEqual([401, 401, 401, 401, 401, 401, 429]);
  });

  it('sin las variables la función no existe, y el resto sigue igual', async () => {
    // El entorno se lee al cargar los módulos.
    jest.resetModules();
    const { createTestApp: otra } = require('./support/test-app') as { createTestApp: typeof createTestApp };
    const apagado = await otra({ WEBAUTHN_ORIGEN: '', WEBAUTHN_RP_ID: '' });
    const r = await request(apagado.getHttpServer()).post('/api/auth/publicAuth/login-llave/opciones').send({});
    expect(r).toMatchObject({ status: 404, body: { error: { code: 'LLAVES_APAGADAS' } } });
    expect((await request(apagado.getHttpServer()).get('/api/health/live')).status).toBe(200);
    await apagado.close();
  });
});
