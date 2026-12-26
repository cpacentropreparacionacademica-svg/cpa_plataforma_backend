import { HttpStatus } from '@nestjs/common';
import * as XLSX from 'xlsx';
import { ErrorNegocio } from '../../../../common/errors/error-negocio';
import { assertZipExpandsWithin } from '../../../../common/files/zip-size.util';

/** Lo que se sabe de una celda antes de interpretarla. */
export interface Celda {
  texto: string;
  numero?: number;
  fecha?: string;
  formula?: boolean;
}
export type Matriz = Celda[][];
export interface ArchivoLeido {
  tipo: 'XLSX' | 'XLS' | 'CSV' | 'HTML';
  filas: Matriz;
}

const MAX_FILAS = 20_000;
const MAX_COLUMNAS = 40;
const MAX_ABIERTO = 60 * 1024 * 1024;
const MAX_HOJAS = 30;
const MAX_TEXTO = 500;

const rechazar = (message: string, code = 'ARCHIVO_NO_VALIDO') =>
  new ErrorNegocio(HttpStatus.BAD_REQUEST, message, { code, field: 'archivo' });

/**
 * Lee el archivo sin interpretar nada: ni fechas, ni separadores, ni fórmulas. Lo que decide el
 * tipo es el contenido; muchos bancos descargan una tabla HTML o un texto con nombre `.xls`.
 */
export function leerArchivo(contenido: Buffer): ArchivoLeido {
  if (!contenido.length) throw rechazar('El archivo está vacío.');
  const inicio = contenido.subarray(0, 4).toString('latin1');
  let leido: ArchivoLeido;
  if (inicio === 'PK\u0003\u0004') {
    assertZipExpandsWithin(contenido, MAX_ABIERTO);
    leido = { tipo: 'XLSX', filas: leerLibro(contenido) };
  } else if (inicio === '\u00d0\u00cf\u0011\u00e0') {
    leido = { tipo: 'XLS', filas: leerLibro(contenido) };
  } else if (inicio.startsWith('%PDF')) {
    throw rechazar('Es un PDF. Descarga el extracto del banco en Excel o CSV.');
  } else {
    const texto = decodificar(contenido);
    leido = /<table[\s>]/i.test(texto)
      ? { tipo: 'HTML', filas: leerHtml(texto) }
      : { tipo: 'CSV', filas: leerCsv(texto) };
  }
  if (!leido.filas.some((fila) => fila.some((celda) => celda.texto))) throw rechazar('El archivo no tiene datos.');
  return leido;
}

const demasiadas = () =>
  rechazar(`El archivo tiene más de ${MAX_FILAS} filas. Descarga un periodo más corto.`, 'ARCHIVO_MUY_GRANDE');
const muchasHojas = () => rechazar(`El archivo tiene más de ${MAX_HOJAS} hojas: deja solo la del extracto.`);
const muyAncho = () => rechazar(`El archivo tiene más de ${MAX_COLUMNAS} columnas: no parece un extracto.`);

function leerLibro(contenido: Buffer): Matriz {
  let libro: XLSX.WorkBook;
  try {
    // Primero solo los nombres: abrir cientos de hojas para usar una cuesta segundos.
    const { SheetNames: nombres } = XLSX.read(contenido, { type: 'buffer', bookSheets: true });
    if (nombres.length > MAX_HOJAS) throw muchasHojas();
    libro = XLSX.read(contenido, { type: 'buffer', cellNF: true, cellFormula: true, sheetRows: MAX_FILAS + 1 });
  } catch (error) {
    if (error instanceof ErrorNegocio) throw error;
    throw rechazar('No se pudo abrir el archivo. Si tiene clave, quítasela y guárdalo de nuevo como Excel.');
  }
  // La primera hoja visible con datos: algunos bancos ponen una portada.
  const hojas = libro.SheetNames.filter((_, i) => !libro.Workbook?.Sheets?.[i]?.Hidden).map((n) => libro.Sheets[n]);
  const hoja = hojas.filter((h) => h?.['!ref']).sort((a, b) => alto(b) - alto(a))[0];
  if (!hoja) throw rechazar('El archivo no tiene datos.');
  if (alto(hoja) > MAX_FILAS) throw demasiadas();
  const rango = XLSX.utils.decode_range(hoja['!ref'] as string);
  // El rango lo declara el archivo y puede mentir: se recorre solo hasta la última columna con datos.
  let ultima = rango.s.c;
  for (const [donde, celda] of Object.entries(hoja)) {
    const conDatos = donde[0] !== '!' && String((celda as XLSX.CellObject).v ?? '').trim();
    if (conDatos) ultima = Math.max(ultima, XLSX.utils.decode_cell(donde).c);
  }
  if (ultima - rango.s.c >= MAX_COLUMNAS) throw muyAncho();
  const de1904 = Boolean(libro.Workbook?.WBProps?.date1904);
  const filas: Matriz = [];
  for (let f = rango.s.r; f <= rango.e.r; f += 1) {
    const fila: Celda[] = [];
    for (let c = rango.s.c; c <= ultima; c += 1) {
      const celda = hoja[XLSX.utils.encode_cell({ r: f, c })] as XLSX.CellObject | undefined;
      fila.push(celda ? deExcel(celda, de1904) : { texto: '' });
    }
    filas.push(fila);
  }
  return ajustarAncho(filas);
}

const alto = (hoja: XLSX.WorkSheet) => {
  const rango = XLSX.utils.decode_range((hoja['!fullref'] ?? hoja['!ref'] ?? 'A1') as string);
  return rango.e.r - rango.s.r + 1;
};

function deExcel(celda: XLSX.CellObject, de1904: boolean): Celda {
  const formula = celda.f !== undefined ? { formula: true } : {};
  if (celda.t === 'e') return { texto: String(celda.w ?? '#ERROR'), ...formula };
  if (celda.t === 'n' && typeof celda.v === 'number') {
    if (celda.z && XLSX.SSF.is_date(String(celda.z))) {
      const partes = XLSX.SSF.parse_date_code(celda.v, { date1904: de1904 });
      if (partes?.y) {
        const fecha = [partes.y, partes.m, partes.d].map((n) => String(n).padStart(2, '0')).join('-');
        return { texto: fecha, fecha, ...formula };
      }
    }
    // Sin notación científica: una referencia de 15 cifras guardada como número se lee entera.
    const texto = Number.isInteger(celda.v) ? celda.v.toFixed(0) : String(celda.v);
    return { texto, numero: celda.v, ...formula };
  }
  return { texto: recortar(celda.v), ...formula };
}

const recortar = (valor: unknown) =>
  String(valor ?? '')
    .slice(0, MAX_TEXTO)
    .trim();

/** Quita las columnas vacías del final: un formato aplicado a toda la hoja no son datos. */
function ajustarAncho(filas: Matriz): Matriz {
  let ancho = 0;
  for (const fila of filas) {
    for (let c = fila.length - 1; c >= ancho; c -= 1) if (fila[c].texto) ancho = c + 1;
  }
  if (ancho > MAX_COLUMNAS) throw muyAncho();
  return filas.map((fila) => Array.from({ length: ancho }, (_, c) => fila[c] ?? { texto: '' }));
}

function decodificar(contenido: Buffer): string {
  if (contenido[0] === 0xff && contenido[1] === 0xfe) return contenido.subarray(2).toString('utf16le');
  if (contenido.includes(0)) throw rechazar('El archivo no es un Excel ni un CSV.');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(contenido);
  } catch {
    return new TextDecoder('windows-1252').decode(contenido);
  }
}

function leerCsv(texto: string): Matriz {
  const separador = elegirSeparador(texto);
  const filas: Matriz = [];
  let fila: Celda[] = [];
  let valor = '';
  let entreComillas = false;
  const cerrarCelda = () => {
    // Excel escribe ="00123" para que un código conserve sus ceros: no es una fórmula.
    const limpio = /^="([^"]*)"$/.exec(valor.trim())?.[1] ?? valor;
    fila.push({ texto: recortar(limpio), ...(/^=/.test(limpio.trim()) ? { formula: true } : {}) });
    if (fila.length > MAX_COLUMNAS * 2) throw muyAncho();
    valor = '';
  };
  const cerrarFila = () => {
    cerrarCelda();
    filas.push(fila);
    if (filas.length > MAX_FILAS) throw demasiadas();
    fila = [];
  };
  for (let i = 0; i < texto.length; i += 1) {
    const letra = texto[i];
    if (entreComillas) {
      if (letra !== '"') valor += letra;
      else if (texto[i + 1] === '"') valor += texto[(i += 1)];
      else entreComillas = false;
    } else if (letra === '"' && !valor.trim()) {
      entreComillas = true;
      valor = '';
    } else if (letra === separador) cerrarCelda();
    else if (letra === '\n') cerrarFila();
    else if (letra !== '\r') valor += letra;
  }
  if (valor || fila.length) cerrarFila();
  return ajustarAncho(filas);
}

/** El separador que divide más líneas en la misma cantidad de columnas. */
function elegirSeparador(texto: string): string {
  const lineas = texto
    .slice(0, 40_000)
    .split('\n', 80)
    .filter((linea) => linea.trim());
  let mejor = { separador: ';', puntos: 0 };
  for (const separador of [';', '\t', '|', ',']) {
    const veces = new Map<number, number>();
    for (const linea of lineas) {
      const n = linea.replace(/"[^"]*"/g, '').split(separador).length - 1;
      if (n > 0) veces.set(n, (veces.get(n) ?? 0) + 1);
    }
    const puntos = Math.max(0, ...[...veces].map(([n, total]) => total * Math.min(n, 8)));
    if (puntos > mejor.puntos) mejor = { separador, puntos };
  }
  return mejor.separador;
}

const ENTIDADES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const LETRAS: Record<string, string> = { acute: '\u0301', tilde: '\u0303', uml: '\u0308' };

function sinEtiquetas(html: string): string {
  return recortar(
    html
      .slice(0, 5000)
      .replace(/<[^<>]{0,2000}>/g, ' ')
      .replace(/&#(\d{1,6});/g, (_, n: string) => (Number(n) < 0x110000 ? String.fromCodePoint(Number(n)) : ' '))
      .replace(/&([a-z])(acute|tilde|uml);/gi, (_, l: string, marca: string) => `${l}${LETRAS[marca.toLowerCase()]}`)
      .replace(/&([a-z]{2,6});/gi, (todo, nombre: string) => ENTIDADES[nombre.toLowerCase()] ?? todo)
      .normalize('NFC')
      .replace(/\s+/g, ' '),
  );
}

/** Recorre las filas una sola vez, sin construir la página ni ejecutar nada. */
function leerHtml(html: string): Matriz {
  const filas: Matriz = [];
  for (const trozo of html.split(/<tr\b/i).slice(1)) {
    const fila = trozo
      .split(/<\/tr\b/i, 1)[0]
      .split(/<t[dh]\b/i)
      .slice(1, MAX_COLUMNAS + 2)
      .map((celda) => ({ texto: sinEtiquetas(celda.slice(celda.indexOf('>') + 1).split(/<\/t[dh]\b/i, 1)[0]) }));
    if (fila.length) filas.push(fila);
    if (filas.length > MAX_FILAS) throw demasiadas();
  }
  return ajustarAncho(filas);
}
