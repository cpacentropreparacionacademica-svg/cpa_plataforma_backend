import { HttpException, HttpStatus } from '@nestjs/common';

/** Detalle estructurado que acompaña a todo error de la API en `error`. */
export interface DetalleError {
  /** Código estable, pensado para que el frontend decida qué hacer sin leer el texto. */
  code: string;
  /** Campo afectado, con el mismo nombre que en el cuerpo de la solicitud. */
  field?: string | null;
  fields?: string[];
  /** Posición (desde 0) de la fila con error en un envío por lote. */
  index?: number | null;
  /** Datos con los que la pantalla se corrige sola: el registro vigente, los choques… */
  datos?: Record<string, unknown>;
}

type DetalleCompleto = Required<Omit<DetalleError, 'datos'>>;

/** Error de negocio: mensaje en español para la persona y código estable para el programa. */
export class ErrorNegocio extends HttpException {
  /** `cause` es para el servidor: nunca sale en la respuesta. */
  constructor(status: HttpStatus, message: string, detalle: DetalleError, cause?: unknown) {
    super({ statusCode: status, message, error: completarDetalle(detalle) }, status, { cause });
  }
}

const CODIGO_POR_ESTADO: Record<number, string> = {
  400: 'SOLICITUD_INVALIDA',
  401: 'NO_AUTENTICADO',
  403: 'SIN_PERMISO',
  404: 'NO_ENCONTRADO',
  409: 'CONFLICTO',
  413: 'SOLICITUD_MUY_GRANDE',
  422: 'REGLA_NO_CUMPLIDA',
  429: 'DEMASIADAS_SOLICITUDES',
};

/** Los `datos` salen junto al código: `error.actual`, `error.choques`. */
export function completarDetalle({ datos, ...detalle }: DetalleError): DetalleCompleto {
  const fields = detalle.fields ?? (detalle.field ? [detalle.field] : []);
  return {
    ...datos,
    code: detalle.code,
    field: detalle.field ?? fields[0] ?? null,
    fields,
    index: detalle.index ?? null,
  };
}

/** Lee el detalle de cualquier excepción HTTP; las que no lo traen reciben uno por su estado. */
export function detalleDeError(exception: HttpException | null, status: number): DetalleCompleto {
  const payload = exception?.getResponse();
  const error = payload && typeof payload === 'object' ? (payload as { error?: unknown }).error : undefined;
  if (error && typeof error === 'object' && typeof (error as DetalleError).code === 'string') {
    // Lo que escribió `ErrorNegocio` ya está completo, con sus datos adicionales.
    return { ...error, ...completarDetalle(error as DetalleError) };
  }
  // Otras excepciones propias llevan el código junto al mensaje.
  const codigo = payload && typeof payload === 'object' ? (payload as { code?: unknown }).code : undefined;
  if (typeof codigo === 'string') return completarDetalle({ code: codigo });
  return completarDetalle({ code: CODIGO_POR_ESTADO[status] ?? (status >= 500 ? 'ERROR_INTERNO' : 'ERROR') });
}

/** Añade la posición de la fila a un error ocurrido dentro de un lote. */
export function conIndice(error: unknown, index: number): unknown {
  if (!(error instanceof HttpException)) return error;
  const status = error.getStatus();
  // Lo adicional (cuánto queda, cuánto falta) también le sirve a la pantalla.
  const { code, field, fields, index: previo, ...datos } = detalleDeError(error, status);
  if (previo !== null) return error;
  const mensaje = /\bfila \d+|items\[\d+\]|l[ií]nea \d+/i.test(error.message)
    ? error.message
    : `Fila ${index + 1}: ${error.message}`;
  return new ErrorNegocio(status, mensaje, { code, field, fields, index, datos }, error.cause);
}

/** El mismo error con los campos como los llama la solicitud, cuando difieren de los de la base. */
export function conCampos(error: unknown, nombres: Record<string, string>): unknown {
  if (!(error instanceof ErrorNegocio)) return error;
  const detalle = detalleDeError(error, error.getStatus());
  return new ErrorNegocio(
    error.getStatus(),
    error.message,
    {
      ...detalle,
      field: detalle.field && (nombres[detalle.field] ?? detalle.field),
      fields: detalle.fields.map((campo) => nombres[campo] ?? campo),
    },
    error.cause,
  );
}
