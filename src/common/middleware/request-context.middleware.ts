import { BadRequestException, Injectable, NestMiddleware } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { conContextoDePeticion } from '../auditoria/contexto-auditoria';

const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** Identifica cada petición y abre su contexto de auditoría. */
@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  use(request: Request, response: Response, next: NextFunction): void {
    const suppliedId = request.header('x-request-id');
    request.requestId = suppliedId && SAFE_REQUEST_ID.test(suppliedId) ? suppliedId : randomUUID();
    response.setHeader('X-Request-Id', request.requestId);
    // PostgreSQL rechaza el carácter nulo: sin esto una búsqueda así respondía 500.
    if (/%00/.test(request.originalUrl)) throw new BadRequestException('La dirección contiene un carácter no válido.');
    conContextoDePeticion(request, next);
  }
}
