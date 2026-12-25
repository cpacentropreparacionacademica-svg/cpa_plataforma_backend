import { types } from 'pg';

/**
 * Cómo se leen las fechas de PostgreSQL.
 *
 * Por defecto el driver convierte `date` y `timestamp` en un `Date` usando la zona del
 * PROCESO. Con el servidor en UTC, una clase guardada a las 09:00 salía como
 * `09:00:00.000Z`: el navegador la mostraba a las 05:00 y, al editarla, la devolvía
 * corrida. Aquí salen como texto, tal como están guardadas. `timestamptz` sí es un
 * instante y conserva su conversión.
 */
const OID_DATE = 1082;
const OID_TIMESTAMP = 1114;

export function leerTimestampSinZona(valor: string): string {
  return valor.replace(' ', 'T').replace(/\.\d+$/, '');
}

types.setTypeParser(OID_DATE, (valor: string) => valor);
types.setTypeParser(OID_TIMESTAMP, leerTimestampSinZona);
