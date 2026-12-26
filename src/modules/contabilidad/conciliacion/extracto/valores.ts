import { esFechaValida } from '../../../../common/utils/fecha-negocio.util';
import { Celda } from './celdas';

export type OrdenFecha = 'DMA' | 'MDA';
export type Decimal = '.' | ',';

const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const MESES_EN: Record<string, number> = { jan: 1, apr: 4, aug: 8, set: 9, dec: 12 };
const HORA = '(?:[ T,]+\\d{1,2}[:.]\\d{2}(?:[:.]\\d{2}(?:\\.\\d+)?)?(?: ?[ap]\\.? ?m\\.?)?)?';
const FECHA = new RegExp(`^(\\d{1,4})[/.\\- ]+(\\d{1,2}|[a-z]{3,10})\\.?[/.\\- ]+(\\d{2,4})${HORA}$`, 'i');
const COMPACTA = new RegExp(`^(\\d{4})(\\d{2})(\\d{2})${HORA}$`, 'i');

/** Las tres partes de una fecha tal como vienen, o `null` si no lo es. */
export function partesDeFecha(texto: string): { a: number; b: number; c: number; mesEscrito: boolean } | null {
  const junta = COMPACTA.exec(texto);
  const partes = junta ?? FECHA.exec(texto);
  if (!partes) return null;
  const mes = /[a-z]/i.test(partes[2]) ? mesDe(partes[2]) : 0;
  if (mes === null) return null;
  return { a: Number(partes[1]), b: mes || Number(partes[2]), c: Number(partes[3]), mesEscrito: mes > 0 };
}

function mesDe(nombre: string): number | null {
  const corto = nombre.slice(0, 3).toLowerCase();
  return MESES_EN[corto] ?? (MESES.includes(corto) ? MESES.indexOf(corto) + 1 : null);
}

export function leerFecha(celda: Celda, orden: OrdenFecha): string | null {
  if (celda.fecha) return celda.fecha;
  const partes = partesDeFecha(celda.texto.trim());
  if (!partes) return null;
  const { a, b, c, mesEscrito } = partes;
  const [anio, mes, dia] = a > 31 ? [a, b, c] : mesEscrito || orden === 'DMA' ? [c, b, a] : [c, a, b];
  const fecha = [anio < 100 ? 2000 + anio : anio, mes, dia].map((n) => String(n).padStart(2, '0')).join('-');
  return esFechaValida(fecha) ? fecha : null;
}

/** Quita la moneda y separa el signo. `null`: no parece un importe. */
function partirImporte(texto: string): { signo: 1 | -1; cifras: string } | null {
  let resto = texto.replace(/[\s\u00a0\u202f']/g, '').replace(/\u2212/g, '-');
  let signo: 1 | -1 = 1;
  const contable = /^\((.+)\)$/.exec(resto);
  if (contable) [resto, signo] = [contable[1], -1];
  resto = resto.replace(/^(bs\.?|bob|usd|\$us\.?|\$)|(bs\.?|bob|usd|\$us\.?|\$)$/gi, '');
  const sufijo = /^(.*\d)(cr|db|c|d|\+|-)$/i.exec(resto);
  if (sufijo) {
    resto = sufijo[1];
    if (/^(db|d|-)$/i.test(sufijo[2])) signo = -1;
  }
  const prefijo = /^([+-])(.+)$/.exec(resto);
  if (prefijo) {
    resto = prefijo[2].replace(/^(bs\.?|bob|\$)/i, '');
    if (prefijo[1] === '-') signo = -1;
  }
  return /^\d[\d.,]*$/.test(resto) || /^[.,]\d+$/.test(resto) ? { signo, cifras: resto } : null;
}

const EXACTO: Record<Decimal, RegExp> = {
  '.': /^(\d+|\d{1,3}(,\d{3})+)?(\.\d{1,2})?$/,
  ',': /^(\d+|\d{1,3}(\.\d{3})+)?(,\d{1,2})?$/,
};

/** Céntimos enteros, `null` si está vacía, o `undefined` si no se entiende. Nunca redondea. */
export function leerImporte(celda: Celda, decimal: Decimal): number | null | undefined {
  if (celda.fecha) return undefined;
  if (celda.numero !== undefined) {
    const centimos = Math.round(celda.numero * 100);
    const exacto = Math.abs(celda.numero * 100 - centimos) < 1e-3 && Math.abs(centimos) <= 1e13;
    return exacto ? centimos : undefined;
  }
  const texto = celda.texto.trim();
  if (!texto || /^[-–—.]+$/.test(texto)) return null;
  const partes = partirImporte(texto);
  if (!partes || !EXACTO[decimal].test(partes.cifras)) return undefined;
  const [entero, fraccion = ''] = partes.cifras.split(decimal);
  const cifras = entero.replace(/[.,]/g, '') || '0';
  if (cifras.length > 11) return undefined;
  return partes.signo * (Number(cifras) * 100 + Number(fraccion.padEnd(2, '0'))) || 0;
}

/** Qué signo separa los decimales en estos textos. `seguro: false` si nada lo aclara. */
export function detectarDecimal(textos: string[]): { decimal: Decimal; seguro: boolean } {
  let punto = 0;
  let coma = 0;
  const dudosos = new Set<string>();
  for (const texto of textos) {
    const cifras = partirImporte(texto)?.cifras;
    if (!cifras) continue;
    const ultimo = Math.max(cifras.lastIndexOf('.'), cifras.lastIndexOf(','));
    if (ultimo < 0) continue;
    const signo = cifras[ultimo];
    const otro = signo === '.' ? ',' : '.';
    const veces = cifras.split(signo).length - 1;
    const esDecimal = cifras.length - ultimo - 1 !== 3 || cifras.includes(otro);
    if (veces === 1 && !esDecimal) dudosos.add(signo);
    else if ((signo === '.') === (veces === 1)) punto += 1;
    else coma += 1;
  }
  // «1.234» y nada más: un importe no lleva tres decimales, así que el punto separa los miles.
  if (punto === coma) return { decimal: dudosos.has('.') ? ',' : '.', seguro: punto === 0 && dudosos.size === 0 };
  return { decimal: punto > coma ? '.' : ',', seguro: Math.min(punto, coma) === 0 };
}

/** Día y mes se distinguen si alguno pasa de 12. Si no, se supone día/mes, como en Bolivia. */
export function detectarOrden(textos: string[]): { orden: OrdenFecha; seguro: boolean } {
  let dma = 0;
  let mda = 0;
  let iguales = 0;
  for (const texto of textos) {
    const partes = partesDeFecha(texto.trim());
    if (!partes) continue;
    if (partes.a > 31 || partes.mesEscrito) iguales += 1;
    else if (partes.a > 12) dma += 1;
    else if (partes.b > 12) mda += 1;
  }
  return { orden: mda > dma ? 'MDA' : 'DMA', seguro: dma > 0 !== mda > 0 || (iguales > 0 && dma + mda === 0) };
}
