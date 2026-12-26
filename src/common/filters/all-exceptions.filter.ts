import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { detalleDeError } from '../errors/error-negocio';
import { toHttpDatabaseException } from '../utils/database-error.util';
import { TooManyAttemptsException } from '../security/attempt-limiter.service';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(original: unknown, host: ArgumentsHost): void {
    // Un error de base que nadie tradujo no debe llegar como «Error interno».
    const exception = toHttpDatabaseException(original) ?? original;
    const context = host.switchToHttp();
    const request = context.getRequest<Request>();
    const response = context.getResponse<Response>();
    const status = this.getStatus(exception);
    const code = this.getPublicCode(exception);

    if (status >= 500) {
      const error = exception instanceof Error ? exception : new Error('Unknown non-Error exception');
      this.logger.error(
        `${request.method} ${request.originalUrl} failed [requestId=${request.requestId ?? 'missing'}]`,
        error.stack,
      );
    }

    if (exception instanceof TooManyAttemptsException) {
      response.setHeader('Retry-After', String(exception.retryAfterSeconds));
    }

    response.status(status).json({
      success: false,
      message: this.getPublicMessage(exception, status),
      statusCode: status,
      ...(code ? { code } : {}),
      requestId: request.requestId,
      timestamp: new Date().toISOString(),
      error: detalleDeError(exception instanceof HttpException ? exception : null, status),
    });
  }

  /**
   * Los analizadores de cuerpo de Express lanzan sus propios errores 4xx (JSON demasiado
   * grande, codificación no admitida...). Sin reconocerlos salían como 500.
   */
  private getStatus(exception: unknown): number {
    if (exception instanceof HttpException) return exception.getStatus();
    const status = isExposedClientError(exception) ? exception.status : undefined;
    return status ?? HttpStatus.INTERNAL_SERVER_ERROR;
  }

  private getPublicCode(exception: unknown): string | undefined {
    if (!(exception instanceof HttpException)) return undefined;
    const payload = exception.getResponse();
    const code = typeof payload === 'object' && payload ? (payload as { code?: unknown }).code : undefined;
    return typeof code === 'string' ? code : undefined;
  }

  private getPublicMessage(exception: unknown, status: number): string {
    if (status === 413) return 'El contenido enviado supera el tamaño permitido.';
    if (isExposedClientError(exception)) return 'La solicitud no pudo ser procesada.';
    if (!(exception instanceof HttpException)) return 'Error interno del servidor.';
    // Nest responde «Cannot GET /api/…» cuando la ruta no existe.
    if (/^Cannot [A-Z]+ \//.test(exception.message)) return 'Esta función no está disponible.';
    const payload = exception.getResponse();
    if (typeof payload === 'string') return payload;
    if (!payload || typeof payload !== 'object' || !('message' in payload)) {
      return status >= 500 ? 'Error interno del servidor.' : 'La solicitud no pudo ser procesada.';
    }
    const message = (payload as { message?: string | string[] }).message;
    return Array.isArray(message) ? message.join(', ') : message || 'La solicitud no pudo ser procesada.';
  }
}

function isExposedClientError(exception: unknown): exception is Error & { status: number } {
  if (!(exception instanceof Error) || exception instanceof HttpException) return false;
  const { status, expose } = exception as Error & { status?: unknown; expose?: unknown };
  return expose === true && typeof status === 'number' && status >= 400 && status < 500;
}
