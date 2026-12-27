import { HttpException, HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../errors/error-negocio';
import { enumerar, etiquetaCampo, MENSAJES_RESTRICCION } from './database-error-mensajes';

interface ErrorPostgres {
  code?: string;
  detail?: string;
  message?: string;
  table?: string;
  column?: string;
  constraint?: string;
}

/** Avisos del cliente `pg` cuando no consigue una conexión: todavía no se envió nada. */
const SIN_CONEXION = /timeout exceeded when trying to connect/i;
/** PostgreSQL no admite más conexiones, ni del rol, o está arrancando. */
const CONEXIONES_OCUPADAS = ['53300', '57P03'];
/** Se envió, pero la respuesta no llegó: puede haber quedado guardado. */
const SIN_RESPUESTA = /Query read timeout/i;

/** Interbloqueo o serialización: PostgreSQL revirtió todo y repetir es seguro. */
export function esConflictoPasajero(original: unknown): boolean {
  return ['40P01', '40001'].includes(leerErrorPostgres(original).code ?? '');
}

const { BAD_REQUEST, CONFLICT, UNPROCESSABLE_ENTITY } = HttpStatus;

function leerErrorPostgres(error: unknown): ErrorPostgres {
  if (!error || typeof error !== 'object') return {};
  const driver = (error as { driverError?: ErrorPostgres }).driverError;
  // `message` de un Error no se copia con `...`: sin nombrarlo, el aviso del grupo de conexiones llegaba vacío.
  return pickPostgres(driver ?? (error as ErrorPostgres));
}

function pickPostgres(error: ErrorPostgres): ErrorPostgres {
  const { code, detail, message, table, column, constraint } = error;
  return { code, detail, message, table, column, constraint };
}

/** `Key (id_aula)=(99) is not present…` → `['id_aula']`. */
function columnasDelDetalle(detail?: string): string[] {
  const match = /^Key \((.+?)\)=/.exec(detail ?? '');
  if (!match) return [];
  return separarExpresiones(match[1]).map(columnaDeExpresion).filter(Boolean);
}

/** Separa por las comas de primer nivel: `a, COALESCE(b, 0)` son dos expresiones, no tres. */
function separarExpresiones(lista: string): string[] {
  const partes = [''];
  let nivel = 0;
  for (const letra of lista) {
    if (letra === '(') nivel += 1;
    if (letra === ')') nivel -= 1;
    if (letra === ',' && nivel === 0) partes.push('');
    else partes[partes.length - 1] += letra;
  }
  return partes;
}

/** Un índice puede ser sobre una expresión: de `COALESCE(id_tutor, '-1'::integer::bigint)` interesa `id_tutor`. */
function columnaDeExpresion(expresion: string): string {
  const sinLiterales = expresion.replace(/'[^']*'/g, '').replace(/::[\w ]+/g, '').replace(/"/g, '');
  return /\b[a-z_]\w*\b(?!\s*\()/i.exec(sinLiterales)?.[0] ?? '';
}

/** Regla de nombres de PostgreSQL: `<tabla>_<columna>_check`. */
function columnaDelCheck(error: ErrorPostgres): string | undefined {
  const { constraint, table } = error;
  if (!constraint || !table || !constraint.startsWith(`${table}_`)) return undefined;
  return constraint.slice(table.length + 1).replace(/_check\d*$/, '') || undefined;
}

/** Inglés de PostgreSQL, nombres técnicos (`clase_por_hora`), conversiones (`::int`) o rutas de la API. */
const TECNICO = /violates|constraint|relation|invalid input|syntax|\b[a-z]+_[a-z_]+\b|::|\/api\//i;

/** Los triggers propios escriben su MESSAGE en español y para la persona; lo demás no se muestra. */
function esMensajePropio(error: ErrorPostgres): boolean {
  return Boolean(error.message) && !TECNICO.test(error.message as string);
}

function errorDeRestriccion(error: ErrorPostgres, status: HttpStatus, code: string, general: string, campos: string[]) {
  const conocido = MENSAJES_RESTRICCION[error.constraint ?? ''] ?? {};
  const fields = conocido.fields ?? (conocido.field ? [conocido.field] : campos);
  const message = conocido.message ?? (esMensajePropio(error) ? (error.message as string) : general);
  return new ErrorNegocio(conocido.status ?? status, message, { code: conocido.code ?? code, fields }, error);
}

/**
 * Convierte los errores previsibles de PostgreSQL en respuestas 400, 409 o 422.
 * Devuelve `null` cuando el error es realmente interno: ese sí debe ser un 500.
 *
 *   400  el dato está mal formado o falta
 *   409  choca con lo que ya existe o con el estado actual
 *   422  está bien formado pero incumple una regla del negocio
 */
export function toHttpDatabaseException(original: unknown): HttpException | null {
  if (original instanceof HttpException) return original;
  const error = leerErrorPostgres(original);
  if (CONEXIONES_OCUPADAS.includes(error.code ?? '') || (!error.code && SIN_CONEXION.test(error.message ?? ''))) {
    return new ErrorNegocio(HttpStatus.SERVICE_UNAVAILABLE, 'Hay mucha gente a la vez, intenta de nuevo.', {
      code: 'REINTENTAR',
    });
  }
  if (!error.code && SIN_RESPUESTA.test(error.message ?? '')) {
    return new ErrorNegocio(
      HttpStatus.SERVICE_UNAVAILABLE,
      'El sistema está muy ocupado. Espera unos segundos y vuelve a intentarlo; si no estás seguro, revisa si ya quedó registrado.',
      { code: 'REINTENTAR' },
    );
  }
  const detalle = columnasDelDetalle(error.detail);

  switch (error.code) {
    case '23502': {
      const campo = error.column;
      const message = campo ? `El campo ${etiquetaCampo(campo)} es obligatorio.` : 'Faltan campos obligatorios.';
      return new ErrorNegocio(BAD_REQUEST, message, { code: 'DATO_OBLIGATORIO', field: campo });
    }
    case '23503': {
      if (/still referenced|is still referenced/i.test(`${error.detail} ${error.message}`)) {
        return new ErrorNegocio(CONFLICT, 'El registro está en uso por otros datos y no puede eliminarse.', {
          code: 'EN_USO',
        });
      }
      const campo = detalle[0];
      const general = campo
        ? `El valor elegido en ${etiquetaCampo(campo)} no existe. Vuelve a seleccionarlo.`
        : 'Uno de los datos seleccionados no existe.';
      return errorDeRestriccion(error, UNPROCESSABLE_ENTITY, 'REFERENCIA_INEXISTENTE', general, detalle);
    }
    case '23505': {
      const campos = enumerar(detalle.map(etiquetaCampo));
      const general = campos ? `Ya existe un registro con ese valor en ${campos}.` : 'El registro ya existe.';
      return errorDeRestriccion(error, CONFLICT, 'DUPLICADO', general, detalle);
    }
    case '23514': {
      const campo = error.column ?? columnaDelCheck(error);
      const general = campo
        ? `El valor de ${etiquetaCampo(campo)} no es válido.`
        : 'Los datos no cumplen una regla del registro. Revisa los campos relacionados.';
      const code = campo && !MENSAJES_RESTRICCION[error.constraint ?? '']?.message ? 'OPCION_NO_VALIDA' : undefined;
      return errorDeRestriccion(
        error,
        UNPROCESSABLE_ENTITY,
        code ?? 'REGLA_NO_CUMPLIDA',
        general,
        campo ? [campo] : [],
      );
    }
    case '22P02':
    case '22003':
    case '22001':
    case '22007':
    case '22008':
      return errorDeFormato(error.code, error.message ?? '');
    // Un carácter nulo: PostgreSQL no lo guarda en un texto.
    case '22021':
    case '22P05':
    case '22023':
    case '42804':
      return new ErrorNegocio(BAD_REQUEST, 'Uno de los datos enviados tiene un tipo que no corresponde.', {
        code: 'DATO_INVALIDO',
      });
    case '23P01':
      return errorDeRestriccion(error, CONFLICT, 'CONFLICTO', 'Se cruza con algo que ya está registrado.', []);
    case '55000':
      return errorDeRestriccion(error, CONFLICT, 'CONFLICTO', 'La operación no es posible en el estado actual.', []);
    case 'P0001':
      return new ErrorNegocio(CONFLICT, esMensajePropio(error) ? (error.message as string) : 'La operación no está permitida.', {
        code: /planilla/i.test(error.message ?? '') ? 'CLASE_EN_PLANILLA' : 'CONFLICTO',
      });
    case '40001':
    case '40P01':
    case '55P03':
    case '57014':
      return new ErrorNegocio(
        CONFLICT,
        'Otra persona está registrando al mismo tiempo. No se guardó nada: vuelve a intentarlo.',
        { code: 'REINTENTAR' },
      );
    default:
      return null;
  }
}

function errorDeFormato(code: string, message: string): ErrorNegocio {
  const valor = /: "([^"]{1,60})"/.exec(message)?.[1];
  const conValor = valor ? ` Valor recibido: «${valor}».` : '';
  if (code === '22003') {
    return new ErrorNegocio(BAD_REQUEST, 'Uno de los números es demasiado grande.', { code: 'NUMERO_FUERA_DE_RANGO' });
  }
  if (code === '22001') {
    return new ErrorNegocio(BAD_REQUEST, 'Uno de los textos supera la longitud permitida.', { code: 'TEXTO_MUY_LARGO' });
  }
  if (/enum/i.test(message)) {
    return new ErrorNegocio(UNPROCESSABLE_ENTITY, `Una de las opciones elegidas no es válida.${conValor}`, {
      code: 'OPCION_NO_VALIDA',
    });
  }
  if (code !== '22P02' || /date|time/i.test(message)) {
    return new ErrorNegocio(BAD_REQUEST, `Una de las fechas u horas no es válida.${conValor}`, { code: 'FECHA_INVALIDA' });
  }
  return new ErrorNegocio(BAD_REQUEST, `Uno de los datos tiene un formato inválido.${conValor}`, { code: 'DATO_INVALIDO' });
}
