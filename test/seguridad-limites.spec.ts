import request from 'supertest';
import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { createTestApp } from './support/test-app';
import { createTestUser, deleteTestUsers, TestUser } from './support/test-users';

const IDS = { victima: 990201, otro: 990202, listado: 990203 };

/**
 * TRUST_PROXY=2 reproduce la cadena real: Traefik es la conexión y nginx la última
 * dirección de X-Forwarded-For; la anterior es el cliente. Lo que un cliente escriba por su
 * cuenta en la cabecera queda más a la izquierda y no se mira.
 */
describe('Límites de uso', () => {
  let app: INestApplication;
  let db: DataSource;
  const users = {} as Record<keyof typeof IDS, TestUser>;
  const NGINX = '172.18.0.1';
  const via = (client: string, forged = '') => `${forged}${client}, ${NGINX}`;

  const login = (
    client: string,
    username: string,
    password: string,
    extra: { device?: string; forged?: string } = {},
  ) =>
    request(app.getHttpServer())
      .post('/api/auth/publicAuth/login')
      .set('X-Forwarded-For', via(client, extra.forged))
      .send({ nombre_usuario: username, password, ...(extra.device ? { device_token: extra.device } : {}) });
  const fail = async (client: string, username: string, times: number, forged?: (index: number) => string) => {
    const statuses: number[] = [];
    for (let index = 0; index < times; index += 1) {
      statuses.push((await login(client, username, 'incorrecta', { forged: forged?.(index) })).status);
    }
    return statuses;
  };

  beforeAll(async () => {
    app = await createTestApp({
      TRUST_PROXY: '2',
      LOGIN_RATE_LIMIT_MAX: '4',
      LOGIN_RATE_LIMIT_IP_MAX: '8',
      RATE_LIMIT_MAX: '5',
    });
    db = app.get(DataSource);
    for (const key of Object.keys(IDS) as Array<keyof typeof IDS>)
      users[key] = await createTestUser(db, IDS[key], ['ADMIN_GENERAL']);
  }, 60000);

  afterAll(async () => {
    process.env.TRUST_PROXY = 'false';
    if (db?.isInitialized) await deleteTestUsers(db, Object.values(IDS));
    if (app) await app.close();
  });

  it('quien falla se bloquea a sí mismo, no al dueño de la cuenta', async () => {
    expect(await fail('203.0.113.10', users.victima.username, 5)).toEqual([401, 401, 401, 401, 429]);
    const blocked = await login('203.0.113.10', users.victima.username, users.victima.password);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect((await login('203.0.113.11', users.victima.username, users.victima.password)).status).toBe(201);
  });

  it('un dispositivo conocido entra aunque su propia IP esté bloqueada', async () => {
    const first = await login('203.0.113.20', users.victima.username, users.victima.password);
    const device = first.body.data.deviceToken as string;
    await fail('203.0.113.20', users.victima.username, 5);
    expect((await login('203.0.113.20', users.victima.username, users.victima.password)).status).toBe(429);
    expect((await login('203.0.113.20', users.victima.username, users.victima.password, { device })).status).toBe(201);
    // El token de una cuenta no sirve para ganar intentos sobre otra.
    await fail('203.0.113.20', users.otro.username, 5);
    expect((await login('203.0.113.20', users.otro.username, 'incorrecta', { device })).status).toBe(429);
  });

  it('quien copia el token de un dispositivo no deja fuera a su dueño', async () => {
    const first = await login('203.0.113.80', users.otro.username, users.otro.password);
    const device = first.body.data.deviceToken as string;
    for (let index = 0; index < 5; index += 1)
      await login('203.0.113.81', users.otro.username, 'incorrecta', { device });
    expect((await login('203.0.113.80', users.otro.username, users.otro.password, { device })).status).toBe(201);
  });

  it('los intentos rechazados no llenan el cupo de quienes comparten la IP', async () => {
    // 12 personas a la vez con cupo de 8 por IP: alguna espera, pero nadie falló su clave.
    for (let round = 0; round < 3; round += 1) {
      await Promise.all(
        Object.values(users)
          .flatMap((user) => [user, user, user, user])
          .map((user) => login('203.0.113.90', user.username, user.password)),
      );
    }
    expect((await login('203.0.113.90', users.victima.username, users.victima.password)).status).toBe(201);
  });

  it('una cabecera inventada no estrena cupo ni culpa a otra IP', async () => {
    const statuses = await fail('203.0.113.30', users.otro.username, 5, (index) => `198.51.100.${index}, `);
    expect(statuses[4]).toBe(429);
    const session = await login('203.0.113.31', users.otro.username, users.otro.password, {
      forged: '198.51.100.99, ',
    });
    expect(session.status).toBe(201);
    const [row] = await db.query('SELECT ip_acceso FROM seguridad.sesion WHERE id_sesion = $1', [
      session.body.data.session.id_sesion,
    ]);
    expect(row.ip_acceso).toBe('203.0.113.31');
  });

  it('frena a una IP que prueba muchas cuentas y no cuenta los ingresos correctos', async () => {
    const statuses: number[] = [];
    for (let index = 0; index < 10; index += 1)
      statuses.push((await login('203.0.113.40', `nadie.${index}`, 'incorrecta')).status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(8);
    expect(statuses.filter((status) => status === 429)).toHaveLength(2);

    for (let index = 0; index < 12; index += 1) {
      expect((await login('203.0.113.41', users.otro.username, users.otro.password)).status).toBe(201);
    }
  });

  it('una ráfaga simultánea no supera el cupo', async () => {
    const statuses = await Promise.all(
      Array.from({ length: 12 }, () =>
        login('203.0.113.50', users.otro.username, 'incorrecta').then((response) => response.status),
      ),
    );
    expect(statuses.filter((status) => status === 401)).toHaveLength(4);
  });

  it('dos IPv6 de la misma red /64 comparten cupo', async () => {
    await fail('2001:db8:1:1::1', users.otro.username, 4);
    expect((await login('2001:db8:1:1::2', users.otro.username, 'incorrecta')).status).toBe(429);
    expect((await login('2001:db8:1:2::1', users.otro.username, users.otro.password)).status).toBe(201);
  });

  it('el cupo general es por usuario y por recurso, aunque compartan IP', async () => {
    const [a, b] = await Promise.all(
      [users.listado, users.otro].map(
        async (user) => (await login('203.0.113.60', user.username, user.password)).body.data.sessionToken,
      ),
    );
    const list = (token: string, resource: string) =>
      request(app.getHttpServer())
        .get(`/api/personas/${resource}?limit=1`)
        .set('X-Session-Token', token)
        .set('X-Forwarded-For', via('203.0.113.60'));
    for (let index = 0; index < 5; index += 1) expect((await list(a, 'persona')).status).toBe(200);
    expect((await list(a, 'persona')).status).toBe(429);
    expect((await list(a, 'tutor')).status).toBe(200);
    expect((await list(b, 'persona')).status).toBe(200);
  });

  it('una cuenta inexistente tarda lo mismo que una real', async () => {
    const time = async (username: string, client: string) => {
      const samples: number[] = [];
      for (let index = 0; index < 4; index += 1) {
        const start = process.hrtime.bigint();
        await login(client, username, 'incorrecta');
        samples.push(Number(process.hrtime.bigint() - start) / 1e6);
      }
      return Math.min(...samples);
    };
    const [real, missing] = [
      await time(users.listado.username, '203.0.113.70'),
      await time('nadie.existe', '203.0.113.71'),
    ];
    expect(missing).toBeGreaterThan(real * 0.5);
  });
});
