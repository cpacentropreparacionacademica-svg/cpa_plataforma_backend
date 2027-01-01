import { CanActivate, ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';
import { getPositiveInteger } from '../../config/runtime-config.util';
import { RESOURCES } from '../../modules/resource-registry';
import { AttemptLimiterService, TooManyAttemptsException } from '../security/attempt-limiter.service';
import { isPrivateIp, rateLimitIp } from '../utils/client-ip.util';
import { isFoto, isHealthProbe } from './in-memory-rate-limit.guard';

const KNOWN_RESOURCE_PATHS = new Set(RESOURCES.map((resource) => resource.routePath));

/**
 * Límite general de uso. Corre después de OpaqueSessionGuard:
 *   - con sesión, el cupo es de cada usuario y de cada recurso, así que un salón entero
 *     detrás de la misma IP no se bloquea entre sí;
 *   - sin sesión (rutas públicas), el cupo es por IP.
 * Los intentos de clave tienen además su propio control en LoginThrottleService.
 */
@Injectable()
export class RedisRateLimitGuard implements CanActivate {
  private readonly logger = new Logger('RateLimit');
  private proxyWarningSent = false;

  constructor(private readonly config: ConfigService, private readonly limiter: AttemptLimiterService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const httpContext = context.switchToHttp();
    const request = httpContext.getRequest<Request>();
    const response = httpContext.getResponse<Response>();
    if (request.method === 'OPTIONS') return true;
    // Las sondas de salud no cuentan: el healthcheck de Docker pega cada 30 s desde 127.0.0.1 y,
    // sumado al tráfico del proxy, agotaba el cupo de 100 por ventana y dejaba el contenedor
    // «unhealthy» con un 429 que no era del negocio.
    if (isHealthProbe(request.path) || isFoto(request.method, request.path)) return true;
    this.warnIfClientIpIsHidden(request);

    const userId = request.user?.idPersona;
    const windowMs = getPositiveInteger(this.config, 'RATE_LIMIT_WINDOW_MS', 900000);
    const maximumRequests = userId
      ? getPositiveInteger(this.config, 'RATE_LIMIT_MAX', 600)
      : getPositiveInteger(this.config, 'PUBLIC_RATE_LIMIT_MAX', 300);
    const owner = userId ? `user:${userId}` : `ip:${rateLimitIp(request.ip)}`;
    const bucket = await this.limiter.increment(`rate-limit:${owner}:${request.method}:${this.routeKey(request)}`, windowMs);

    response.setHeader('X-RateLimit-Limit', String(maximumRequests));
    response.setHeader('X-RateLimit-Remaining', String(Math.max(0, maximumRequests - bucket.count)));

    if (bucket.count > maximumRequests) {
      throw new TooManyAttemptsException(
        'Demasiadas solicitudes. Intenta nuevamente más tarde.',
        Math.max(1, Math.ceil((bucket.resetAt - Date.now()) / 1000)),
      );
    }
    return true;
  }

  /**
   * Patrón de la ruta con el recurso concreto: `/personas/:resourcePath` compartía un único
   * cupo entre todas las pantallas del módulo. Un nombre de recurso inventado no estrena cupo.
   */
  private routeKey(request: Request): string {
    const pattern = String(request.route?.path || request.path);
    const resourcePath = String(request.params?.resourcePath ?? '');
    return pattern.replace(':resourcePath', KNOWN_RESOURCE_PATHS.has(resourcePath) ? resourcePath : 'desconocido');
  }

  /**
   * Con TRUST_PROXY mal puesto todos los clientes comparten la IP del proxy y los límites
   * por IP castigan a todos. No se corrige leyendo la cabecera, que es falsificable: se avisa.
   */
  private warnIfClientIpIsHidden(request: Request): void {
    if (this.proxyWarningSent || !request.headers['x-forwarded-for'] || !isPrivateIp(request.ip)) return;
    const forwarded = String(request.headers['x-forwarded-for']).split(',').map((value) => value.trim());
    const trustsProxy = Boolean(request.app.get('trust proxy'));
    if (trustsProxy && forwarded.every((value) => isPrivateIp(value))) return;
    this.proxyWarningSent = true;
    this.logger.warn('La IP real del cliente no está llegando: revisa TRUST_PROXY y el proxy (docs/runbooks/proxy-e-ip-real.md).');
  }
}
