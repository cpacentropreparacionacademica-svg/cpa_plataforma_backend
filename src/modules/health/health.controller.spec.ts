import type { DataSource } from 'typeorm';
import type { RedisService } from '../../common/services/redis.service';
import { HealthController } from './health.controller';

const controlador = (base: boolean, redis: { usa: boolean; responde?: boolean }) =>
  new HealthController(
    { query: () => (base ? Promise.resolve([]) : Promise.reject(new Error('sin base'))) } as unknown as DataSource,
    { isEnabled: () => redis.usa, ping: () => Promise.resolve(Boolean(redis.responde)) } as unknown as RedisService,
  );

describe('health/ready', () => {
  it.each([
    [{ usa: true, responde: true }, 'ok'],
    [{ usa: true, responde: false }, 'caido'],
    [{ usa: false }, 'sin_usar'],
  ])('con Redis %j sigue lista, y lo informa aparte', async (redis, estado) => {
    expect(await controlador(true, redis).ready()).toMatchObject({ status: 'ready', redis: estado });
  });

  it('sin base de datos no está lista', async () => {
    await expect(controlador(false, { usa: true, responde: true }).ready()).rejects.toMatchObject({ status: 503 });
  });
});
