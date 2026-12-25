import { ConfigService } from '@nestjs/config';
import { AddressInfo, createServer, Socket } from 'net';
import Redis from 'ioredis';
import { AttemptLimiterService } from '../src/common/security/attempt-limiter.service';
import { RedisService } from '../src/common/services/redis.service';

/**
 * El despliegue cuenta los límites en Redis; sin él se cuentan en memoria. Esta suite
 * comprueba la vía de Redis. En CI es obligatoria; en local se informa como omitida si no
 * se define TEST_REDIS_URL (solo loopback).
 */
const url = process.env.TEST_REDIS_URL ?? '';
const suite = url || process.env.CI ? describe : describe.skip;

suite('Contador de intentos en Redis', () => {
  const prefix = `cpa:test:${process.pid}:${Date.now()}`;
  let redis: RedisService;
  let limiter: AttemptLimiterService;
  let client: Redis;

  beforeAll(async () => {
    if (!/^redis:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url))
      throw new Error('TEST_REDIS_URL debe ser un Redis local.');
    const values: Record<string, string> = { REDIS_URL: url, REDIS_KEY_PREFIX: prefix };
    const config = { get: (key: string, fallback?: unknown) => values[key] ?? fallback } as unknown as ConfigService;
    redis = new RedisService(config);
    limiter = new AttemptLimiterService(config, redis);
    client = new Redis(url);
    expect(await redis.ping()).toBe(true);
  });

  afterAll(async () => {
    const keys = await client.keys(`${prefix}:*`);
    if (keys.length) await client.del(...keys);
    await client.quit();
    await redis.onModuleDestroy();
  });

  it('una ráfaga cuenta exacto y la clave siempre nace con vencimiento', async () => {
    const buckets = await Promise.all(Array.from({ length: 20 }, () => limiter.increment('rafaga', 60000)));
    expect(buckets.map((bucket) => bucket.count).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
    expect(await client.ttl(`${prefix}:rafaga`)).toBeGreaterThan(0);
  });

  it('devuelve un intento, reinicia y no crea contadores sin vencimiento', async () => {
    await limiter.increment('devolver', 60000);
    await limiter.increment('devolver', 60000);
    await limiter.refund('devolver');
    expect(await client.get(`${prefix}:devolver`)).toBe('1');
    await limiter.reset('devolver');
    await limiter.refund('devolver');
    expect(await client.exists(`${prefix}:devolver`)).toBe(0);
  });

  it('un Redis colgado cuesta una espera, no una por petición', async () => {
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      // Responde al saludo y a PING, como un Redis que se queda sin atender el resto.
      socket.on('data', (data) => {
        for (const command of data
          .toString()
          .toLowerCase()
          .match(/\r\n(info|client|ping)\r\n/g) ?? [])
          socket.write(command.includes('ping') ? '+PONG\r\n' : '+OK\r\n');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const values: Record<string, string> = {
      REDIS_URL: `redis://127.0.0.1:${port}`,
      REDIS_CONNECT_TIMEOUT_MS: '300',
      REDIS_COMMAND_TIMEOUT_MS: '300',
    };
    const config = { get: (key: string, fallback?: unknown) => values[key] ?? fallback } as unknown as ConfigService;
    const hung = new RedisService(config);
    const local = new AttemptLimiterService(config, hung);
    try {
      await local.increment('colgado', 60000);
      const start = Date.now();
      for (let index = 0; index < 10; index += 1) await local.increment('colgado', 60000);
      expect(Date.now() - start).toBeLessThan(250);
      expect((await local.increment('colgado', 60000)).count).toBe(12);
    } finally {
      server.close();
      sockets.forEach((socket) => socket.destroy());
      await hung.onModuleDestroy();
    }
  });

  it('agotado el cupo informa cuánto falta', async () => {
    await limiter.reserve('cupo', 1, 60000, 'agotado');
    await expect(limiter.reserve('cupo', 1, 60000, 'agotado')).rejects.toMatchObject({ retryAfterSeconds: 60 });
  });
});
