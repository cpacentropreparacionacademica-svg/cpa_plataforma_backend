import { createParamDecorator, ExecutionContext, HttpStatus } from '@nestjs/common';
import { Request, Response } from 'express';
import { ErrorNegocio } from '../errors/error-negocio';

export const CABECERA_IDEMPOTENCIA = 'Idempotency-Key';
export const CABECERA_REPETIDA = 'Idempotency-Replayed';
const CLAVE_VALIDA = /^[A-Za-z0-9_.:-]{8,200}$/;

/** Lo que un servicio necesita para ejecutar una operación una sola vez. */
export interface SolicitudIdempotente {
  clave?: string;
  idUsuario?: string;
  /** Se llama cuando la respuesta es la guardada de un envío anterior. */
  alRepetir?: () => void;
}

export function leerClaveIdempotencia(valor: unknown): string | undefined {
  const texto = Array.isArray(valor) ? valor[0] : valor;
  if (texto === undefined || texto === null || String(texto).trim() === '') return undefined;
  const clave = String(texto).trim();
  if (!CLAVE_VALIDA.test(clave)) {
    throw new ErrorNegocio(
      HttpStatus.BAD_REQUEST,
      `La cabecera ${CABECERA_IDEMPOTENCIA} debe tener entre 8 y 200 letras, números o los signos _ . : -`,
      { code: 'PARAMETRO_INVALIDO', field: CABECERA_IDEMPOTENCIA },
    );
  }
  return clave;
}

/** Inyecta en el controlador la clave de idempotencia ya validada y ligada al usuario. */
export const Idempotente = createParamDecorator((_: unknown, contexto: ExecutionContext): SolicitudIdempotente => {
  const http = contexto.switchToHttp();
  const request = http.getRequest<Request>();
  const response = http.getResponse<Response>();
  return {
    clave: leerClaveIdempotencia(request.headers[CABECERA_IDEMPOTENCIA.toLowerCase()]),
    idUsuario: request.user?.idPersona,
    alRepetir: () => response.setHeader(CABECERA_REPETIDA, 'true'),
  };
});
