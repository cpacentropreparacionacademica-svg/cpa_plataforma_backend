import { HttpStatus, type ValidationError } from '@nestjs/common';
import { ErrorNegocio } from './error-negocio';

interface Falla {
  campo: string;
  mensajes: string[];
}

/** Las fallas de un DTO, también las de objetos y listas dentro de él: `items.0.cantidad`. */
function aplanar(errores: ValidationError[], padre = ''): Falla[] {
  return errores.flatMap(({ property, constraints, children }) => {
    const campo = `${padre}${property}`;
    const mensajes = Object.values(constraints ?? {}).map((mensaje) => `${padre}${mensaje}`);
    return [...(mensajes.length ? [{ campo, mensajes }] : []), ...aplanar(children ?? [], `${campo}.`)];
  });
}

/** Un dato mal formado dice cuál es: el formulario marca el campo sin leer el texto. */
export function errorDeValidacion(errores: ValidationError[]): ErrorNegocio {
  const fallas = aplanar(errores);
  return new ErrorNegocio(HttpStatus.BAD_REQUEST, fallas.flatMap(({ mensajes }) => mensajes).join(', '), {
    code: 'DATO_INVALIDO',
    fields: fallas.map(({ campo }) => campo),
  });
}
