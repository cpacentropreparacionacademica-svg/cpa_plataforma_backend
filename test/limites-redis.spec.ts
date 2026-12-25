import { ConfigService } from '@nestjs/config';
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

  it('agotado el cupo informa cuánto falta', async () => {
    await limiter.reserve('cupo', 1, 60000, 'agotado');
    await expect(limiter.reserve('cupo', 1, 60000, 'agotado')).rejects.toMatchObject({ retryAfterSeconds: 60 });
  });
});
