import { HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../../common/errors/error-negocio';

/** Errores de la agenda, con el texto que lee la persona. */
type Datos = Record<string, unknown>;

export const noEncontrado = (que = 'Esa clase ya no está en tu calendario.') =>
  new ErrorNegocio(HttpStatus.NOT_FOUND, que, { code: 'NO_ENCONTRADO' });

export const versionVieja = (actual: unknown) =>
  new ErrorNegocio(
    HttpStatus.CONFLICT,
    'Otra persona cambió esta clase. Ya ves la versión actual: revísala y vuelve a intentarlo.',
    { code: 'VERSION_DESACTUALIZADA', field: 'version', datos: { actual } },
  );

export const conflicto = (code: string, mensaje: string, datos?: Datos) =>
  new ErrorNegocio(HttpStatus.CONFLICT, mensaje, { code, datos });

export const sinTransicion = (mensaje: string) => conflicto('TRANSICION_NO_PERMITIDA', mensaje);

export const falta = (field: string, mensaje: string, index?: number) =>
  new ErrorNegocio(HttpStatus.BAD_REQUEST, mensaje, { code: 'DATO_OBLIGATORIO', field, index });

export const parametro = (field: string, mensaje: string) =>
  new ErrorNegocio(HttpStatus.BAD_REQUEST, mensaje, { code: 'PARAMETRO_INVALIDO', field });

export const regla = (code: string, field: string, mensaje: string, index?: number, datos?: Datos) =>
  new ErrorNegocio(HttpStatus.UNPROCESSABLE_ENTITY, mensaje, { code, field, index, datos });
