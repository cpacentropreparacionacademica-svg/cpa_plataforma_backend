import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AttemptLimiterService, TooManyAttemptsException } from '../../common/security/attempt-limiter.service';
import { rateLimitIp } from '../../common/utils/client-ip.util';
import { sha256 } from '../../common/utils/crypto.util';
import { getPositiveInteger } from '../../config/runtime-config.util';

const LOGIN_MESSAGE = 'Demasiados intentos fallidos. Espera unos minutos antes de volver a intentar.';

export interface LoginAttempt {
  ownKey: string;
  ipKey?: string;
}

/**
 * Freno a la adivinación de claves. Solo cuentan los intentos fallidos.
 *
 * Nunca se bloquea «la cuenta»: el cupo es de la pareja cuenta + IP, así que quien falle a
 * propósito desde otra conexión solo se bloquea a sí mismo. Un tope por IP frena además a
 * quien prueba muchas cuentas. Un dispositivo desde el que el usuario ya entró tiene cupo
 * propio y no depende de la IP: ni siquiera alguien en el mismo Wi-Fi puede dejarlo fuera.
 */
@Injectable()
export class LoginThrottleService {
  constructor(private readonly config: ConfigService, private readonly limiter: AttemptLimiterService) {}

  async reserveLogin(params: { ip?: string | null; identifier: string; knownDeviceToken?: string }): Promise<LoginAttempt> {
    const account = sha256(params.identifier.trim().toLowerCase()).slice(0, 32);
    const maximum = getPositiveInteger(this.config, 'LOGIN_RATE_LIMIT_MAX', 10);

    if (params.knownDeviceToken) {
      const ownKey = `login:device:${account}:${sha256(params.knownDeviceToken).slice(0, 32)}`;
      try {
        await this.limiter.reserve(ownKey, maximum, this.windowMs(), LOGIN_MESSAGE);
        return { ownKey };
      } catch (error) {
        // Quien copie el token puede gastar su cupo, pero no dejar fuera al dueño: agotado,
        // el intento se cuenta como el de cualquier dispositivo desconocido.
        if (!(error instanceof TooManyAttemptsException)) throw error;
      }
    }

    const ip = rateLimitIp(params.ip);
    const ownKey = `login:account-ip:${account}:${ip}`;
    const ipKey = `login:ip:${ip}`;
    await this.limiter.reserve(ownKey, maximum, this.windowMs(), LOGIN_MESSAGE);
    try {
      await this.limiter.reserve(ipKey, getPositiveInteger(this.config, 'LOGIN_RATE_LIMIT_IP_MAX', 30), this.windowMs(), LOGIN_MESSAGE);
    } catch (error) {
      // La clave no se llegó a comprobar: el tope de la conexión no gasta el cupo de la persona.
      await this.limiter.refund(ownKey);
      throw error;
    }
    return { ownKey, ipKey };
  }

  async loginSucceeded(attempt: LoginAttempt): Promise<void> {
    await this.limiter.reset(attempt.ownKey);
    if (attempt.ipKey) await this.limiter.refund(attempt.ipKey);
  }

  /** Clave actual equivocada al cambiar la propia: el cupo es del usuario de la sesión. */
  async reserveCurrentPassword(idPersona: string): Promise<LoginAttempt> {
    const ownKey = `current-password:${idPersona}`;
    await this.limiter.reserve(ownKey, 5, this.windowMs(), LOGIN_MESSAGE);
    return { ownKey };
  }

  /** Código de recuperación: es corto, así que el cupo es por cuenta y no por IP. */
  async reserveActionToken(email: string): Promise<LoginAttempt> {
    const ownKey = `action-token:${sha256(email.trim().toLowerCase()).slice(0, 32)}`;
    await this.limiter.reserve(ownKey, 5, this.windowMs(), LOGIN_MESSAGE);
    return { ownKey };
  }

  private windowMs(): number {
    return getPositiveInteger(this.config, 'LOGIN_RATE_LIMIT_WINDOW_MS', 900000);
  }
}
