import { etiquetaCampo } from './database-error-mensajes';
import { HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../errors/error-negocio';

/**
 * Fechas y horas del negocio. Única fuente para saber «qué día es» en el centro.
 *
 * Convención:
 *   - fecha (`date`): texto `YYYY-MM-DD`.
 *   - hora de negocio (`timestamp` sin zona): hora de pared de La Paz,
 *     `YYYY-MM-DDTHH:mm:ss`, sin `Z`.
 *   - instante (`timestamptz`): ISO con `Z`.
 */
export const ZONA_NEGOCIO = 'America/La_Paz';

const FORMATO = new Intl.DateTimeFormat('en-CA', {
  timeZone: ZONA_NEGOCIO,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const FECHA = /^(\d{4})-(\d{2})-(\d{2})$/;
const HORA_LOCAL = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const CON_ZONA = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?\s*(Z|[+-]\d{2}:?(\d{2})?)$/i;

/** Hora de pared de La Paz para un instante: `2026-12-31T20:01:00`. */
export function horaLaPaz(instante: Date = new Date()): string {
  const partes = Object.fromEntries(FORMATO.formatToParts(instante).map((parte) => [parte.type, parte.value]));
  return `${partes.year}-${partes.month}-${partes.day}T${partes.hour}:${partes.minute}:${partes.second}`;
}

/** Fecha de hoy en La Paz. Nunca usar `new Date().toISOString().slice(0, 10)`: es la de UTC. */
export function hoyLaPaz(instante: Date = new Date()): string {
  return horaLaPaz(instante).slice(0, 10);
}

/** `true` solo para fechas que existen: rechaza 2026-02-30. */
export function esFechaValida(valor: unknown): valor is string {
  const match = typeof valor === 'string' ? FECHA.exec(valor) : null;
  if (!match) return false;
  const [anio, mes, dia] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const fecha = new Date(Date.UTC(anio, mes - 1, dia));
  return anio >= 1900 && fecha.getUTCMonth() === mes - 1 && fecha.getUTCDate() === dia;
}

/** Fecha obligatoria y real, o error 400 con el campo afectado. */
export function exigirFecha(valor: unknown, campo: string): string {
  const texto = typeof valor === 'string' ? valor.trim() : valor;
  if (esFechaValida(texto)) return texto;
  throw new ErrorNegocio(HttpStatus.BAD_REQUEST, `El dato «${etiquetaCampo(campo)}» debe ser una fecha válida con formato YYYY-MM-DD.`, {
    code: 'FECHA_INVALIDA',
    field: campo.replace(/^.*\./, ''),
  });
}

/**
 * Fecha de un documento contable. Un año mal tecleado (1999, 2062) no toca ningún periodo
 * abierto y el asiento quedaría perdido fuera de los reportes.
 */
export function exigirFechaContable(valor: unknown, campo: string): string {
  const fecha = exigirFecha(valor, campo);
  const maxima = hoyLaPaz(new Date(Date.now() + 366 * 24 * 60 * 60 * 1000));
  if (fecha >= '2000-01-01' && fecha <= maxima) return fecha;
  throw new ErrorNegocio(
    HttpStatus.BAD_REQUEST,
    `La fecha ${fecha} no parece correcta: revisa el año. Se admite desde 2000 hasta un año después de hoy.`,
    { code: 'FECHA_INVALIDA', field: campo },
  );
}

/**
 * Normaliza lo que llega para una columna sin zona. Una hora con zona se convierte a la
 * hora de pared de La Paz; sin zona, ya lo es.
 */
export function aHoraDeNegocio(valor: unknown, campo: string): string {
  if (valor instanceof Date && !Number.isNaN(valor.getTime())) return horaLaPaz(valor);
  const texto = String(valor ?? '').trim();

  if (CON_ZONA.test(texto)) {
    const instante = new Date(texto.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00'));
    if (esFechaValida(texto.slice(0, 10)) && !Number.isNaN(instante.getTime())) return horaLaPaz(instante);
  }

  const local = HORA_LOCAL.exec(texto);
  if (local && esFechaValida(local[1]) && Number(local[2]) < 24 && Number(local[3]) < 60 && Number(local[4] ?? 0) < 60) {
    return `${local[1]}T${local[2]}:${local[3]}:${local[4] ?? '00'}`;
  }
  if (esFechaValida(texto)) return `${texto}T00:00:00`;

  throw new ErrorNegocio(HttpStatus.BAD_REQUEST, `El dato «${etiquetaCampo(campo)}» debe ser una fecha y hora válidas (YYYY-MM-DDTHH:mm).`, {
    code: 'FECHA_INVALIDA',
    field: campo,
  });
}
