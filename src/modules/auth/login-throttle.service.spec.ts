import { ConfigService } from '@nestjs/config';
import { AttemptLimiterService } from '../../common/security/attempt-limiter.service';
import { RedisService } from '../../common/services/redis.service';
import { LoginThrottleService } from './login-throttle.service';

it('el tope de la conexión no gasta el cupo de la persona', async () => {
  const limites: Record<string, string> = { LOGIN_RATE_LIMIT_MAX: '3', LOGIN_RATE_LIMIT_IP_MAX: '2' };
  const config = { get: (clave: string, defecto?: string) => limites[clave] ?? defecto } as unknown as ConfigService;
  const sinRedis = {
    incrementWithTtl: async () => null,
    decrementIfPresent: async () => undefined,
    delete: async () => undefined,
  } as unknown as RedisService;
  const cupos = new AttemptLimiterService(config, sinRedis);
  const freno = new LoginThrottleService(config, cupos);
  const entrar = (identifier: string) => freno.reserveLogin({ ip: '203.0.113.5', identifier });

  // Otra persona agota el tope de la conexión que comparten.
  const { ipKey } = await entrar('vecino');
  await entrar('vecino');
  for (let i = 0; i < 6; i += 1) await expect(entrar('persona')).rejects.toMatchObject({ status: 429 });

  // Cuando la conexión se libera, conserva sus tres intentos.
  await cupos.reset(ipKey as string);
  await entrar('persona');
  await entrar('persona');
  await cupos.reset(ipKey as string);
  await expect(entrar('persona')).resolves.toBeDefined();
});
