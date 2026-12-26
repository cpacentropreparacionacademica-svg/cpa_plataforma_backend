import { applyDecorators, HttpStatus, Type, ValidationError, ValidationPipe } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { Matches, ValidationOptions } from 'class-validator';
import { ErrorNegocio } from '../../../common/errors/error-negocio';

/**
 * Valida el cuerpo y responde con el campo afectado y, en listas, su posición. El parámetro del
 * controlador se declara `Readonly<XxxDto>` para que no lo valide antes la regla global, que
 * responde sin ese detalle.
 */
export const cuerpo = (expectedType: Type) =>
  new ValidationPipe({
    expectedType,
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    exceptionFactory: (errores: ValidationError[]) => aErrorNegocio(errores[0]),
  });

function aErrorNegocio(primero: ValidationError): ErrorNegocio {
  let error = primero;
  let index: number | null = null;
  while (error.children?.length) {
    error = error.children[0];
    if (/^\d+$/.test(error.property)) index = Number(error.property);
  }
  const [regla, mensaje] = Object.entries(error.constraints ?? {})[0] ?? ['', 'La solicitud no es válida.'];
  const field = error.property;
  if (regla === 'whitelistValidation') {
    return new ErrorNegocio(HttpStatus.BAD_REQUEST, `El campo ${field.slice(0, 40)} no se admite aquí.`, {
      code: 'PARAMETRO_INVALIDO',
      field: field.slice(0, 40),
      index,
    });
  }
  const falta = error.value === undefined || error.value === null || error.value === '';
  return new ErrorNegocio(HttpStatus.BAD_REQUEST, mensaje, {
    code: falta ? 'DATO_OBLIGATORIO' : 'DATO_INVALIDO',
    field,
    index,
  });
}

const aTexto = (valor: unknown): unknown => {
  if (Array.isArray(valor)) return valor.map(aTexto);
  return typeof valor === 'number' ? String(valor) : valor;
};

/** Identificador: llega como texto o número y se usa como texto. */
export const EsId = (message: string, opciones: ValidationOptions = {}) =>
  applyDecorators(
    Transform(({ value }) => aTexto(value)),
    Matches(/^[1-9]\d{0,17}$/, { ...opciones, message }),
  );

export const EsFecha = (message: string, opciones: ValidationOptions = {}) =>
  Matches(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, { ...opciones, message });

export const EsHora = (message: string) => Matches(/^([01]\d|2[0-3]):[0-5]\d$/, { message });

export const EsMomento = (message: string) =>
  Matches(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, { message });

/** Motivo escrito por una persona: de 3 a 200 caracteres sin contar los bordes. */
export const EsMotivo = (message: string) =>
  applyDecorators(
    Transform(({ value }) => (typeof value === 'string' ? value.trim() : value)),
    Matches(/^[\s\S]{3,200}$/, { message }),
  );

export const EsImporte = (message: string) =>
  applyDecorators(
    Transform(({ value }) => aTexto(value)),
    Matches(/^\d{1,8}(\.\d{1,2})?$/, { message }),
  );
