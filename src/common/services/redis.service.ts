import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { getPositiveInteger } from '../../config/runtime-config.util';

const RETRY_PAUSE_MS = 5000;

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: Redis | null;
  private readonly keyPrefix: string;
  private isAvailable = false;
  private retryAt = 0;

  constructor(private readonly config: ConfigService) {
    const redisUrl = this.config.get<string>('REDIS_URL', '').trim();
    this.keyPrefix = this.config.get<string>('REDIS_KEY_PREFIX', 'cpa:backend').trim() || 'cpa:backend';
    if (!redisUrl) {
      this.client = null;
      return;
    }

    this.client = new Redis(redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: Number(this.config.get<string>('REDIS_MAX_RETRIES_PER_REQUEST', '1')),
      enableOfflineQueue: false,
      connectTimeout: getPositiveInteger(this.config, 'REDIS_CONNECT_TIMEOUT_MS', 2000),
      commandTimeout: getPositiveInteger(this.config, 'REDIS_COMMAND_TIMEOUT_MS', 1500),
      retryStrategy: (attempt) => Math.min(attempt * 250, 5000),
    });
    this.client.on('ready', () => { this.isAvailable = true; });
    this.client.on('end', () => { this.isAvailable = false; });
    this.client.on('error', (error) => {
      if (this.isAvailable) this.logger.warn(`Redis became unavailable: ${error.message}`);
      this.isAvailable = false;
    });
  }

  isEnabled(): boolean {
    return this.client !== null;
  }

  async ping(): Promise<boolean> {
    if (!this.client) return false;
    try {
      if (this.client.status === 'wait') await this.client.connect();
      this.isAvailable = (await this.client.ping()) === 'PONG';
      return this.isAvailable;
    } catch {
      this.pause();
      return false;
    }
  }

  async delete(key: string): Promise<void> {
    const client = await this.getClient();
    if (!client) return;
    try {
      await client.del(this.buildKey(key));
    } catch {
      this.pause();
    }
  }

  /**
   * Incrementa un contador de ventana fija. La clave nace con su vencimiento en la misma
   * transacción: con INCR y EXPIRE por separado, un corte entre ambos dejaba un contador
   * eterno y al usuario bloqueado para siempre.
   */
  async incrementWithTtl(key: string, ttlSeconds: number): Promise<{ count: number; ttlSeconds: number } | null> {
    if (ttlSeconds <= 0) return null;
    const client = await this.getClient();
    if (!client) return null;
    try {
      const redisKey = this.buildKey(key);
      const results = await client.multi().set(redisKey, 0, 'EX', ttlSeconds, 'NX').incr(redisKey).ttl(redisKey).exec();
      const count = Number(results?.[1]?.[1]);
      const remaining = Number(results?.[2]?.[1]);
      if (!Number.isSafeInteger(count)) return null;
      return { count, ttlSeconds: remaining > 0 ? remaining : ttlSeconds };
    } catch {
      this.pause();
      return null;
    }
  }

  /** DECR sobre una clave vencida crearía un contador negativo sin vencimiento; nunca baja de cero. */
  async decrementIfPresent(key: string): Promise<void> {
    const client = await this.getClient();
    if (!client) return;
    try {
      await client.eval("if tonumber(redis.call('GET', KEYS[1]) or '0') > 0 then return redis.call('DECR', KEYS[1]) end return 0", 1, this.buildKey(key));
    } catch {
      this.pause();
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.client) return;
    if (this.client.status === 'ready') {
      await this.client.quit().catch(() => this.client?.disconnect(false));
      return;
    }
    this.client.disconnect(false);
  }

  private async getClient(): Promise<Redis | null> {
    if (!this.client) return null;
    if (this.client.status === 'ready' && this.isAvailable) return this.client;
    // Un Redis que no responde (colgado, no caído) agota el tiempo de cada comando. Tras un
    // fallo se trabaja en memoria unos segundos en vez de esperar de nuevo en cada petición.
    if (Date.now() < this.retryAt) return null;
    this.retryAt = Date.now() + RETRY_PAUSE_MS;
    return (await this.ping()) ? this.client : null;
  }

  private pause(): void {
    this.isAvailable = false;
    this.retryAt = Date.now() + RETRY_PAUSE_MS;
  }

  private buildKey(key: string): string {
    return `${this.keyPrefix}:${key}`;
  }
}
