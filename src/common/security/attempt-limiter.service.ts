import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getPositiveInteger } from '../../config/runtime-config.util';
import { RedisService } from '../services/redis.service';
import { BoundedRateLimitStore, RateLimitBucket } from './bounded-rate-limit.store';

/** Se lanza como 429 y el filtro de excepciones añade la cabecera Retry-After. */
export class TooManyAttemptsException extends HttpException {
  constructor(
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super(message, HttpStatus.TOO_MANY_REQUESTS);
  }
}

/**
 * Contador de uso por ventana fija, en Redis si está disponible y en memoria si no.
 *
 * Para los intentos de clave se reserva ANTES de verificar y se devuelve si la clave era
 * correcta: contar después dejaría pasar una ráfaga simultánea completa.
 */
@Injectable()
export class AttemptLimiterService {
  private readonly store = new BoundedRateLimitStore();

  constructor(
    private readonly config: ConfigService,
    private readonly redis: RedisService,
  ) {}

  async increment(key: string, windowMs: number): Promise<RateLimitBucket> {
    const remote = await this.redis.incrementWithTtl(key, Math.ceil(windowMs / 1000));
    if (remote) return { count: remote.count, resetAt: Date.now() + remote.ttlSeconds * 1000 };
    const maximumBuckets = getPositiveInteger(this.config, 'RATE_LIMIT_FALLBACK_MAX_BUCKETS', 10000);
    return { ...this.store.increment(key, windowMs, maximumBuckets) };
  }

  /**
   * Reserva un intento; si el cupo está agotado lanza 429. El intento rechazado se devuelve:
   * si no, los reintentos de quien espera irían llenando un cupo que comparte con otros.
   */
  async reserve(key: string, maximum: number, windowMs: number, message: string): Promise<void> {
    const bucket = await this.increment(key, windowMs);
    if (bucket.count > maximum) {
      await this.refund(key);
      throw new TooManyAttemptsException(message, Math.max(1, Math.ceil((bucket.resetAt - Date.now()) / 1000)));
    }
  }

  /** Devuelve un intento reservado sin borrar los fallos de los demás. */
  async refund(key: string): Promise<void> {
    this.store.decrement(key);
    await this.redis.decrementIfPresent(key);
  }

  async reset(key: string): Promise<void> {
    this.store.delete(key);
    await this.redis.delete(key);
  }
}
