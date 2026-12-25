import { BadRequestException } from '@nestjs/common';
import * as XLSX from 'xlsx';
import { assertZipExpandsWithin } from './zip-size.util';

export const UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
/** Un .xlsx es un ZIP: 1 MB comprimido puede ocupar gigas y detener la API al abrirlo. */
const EXPANDED_MAX_BYTES = 30 * 1024 * 1024;
const ALLOWED_EXTENSIONS = ['.xlsx', '.xls', '.csv'];
/** Una fila más que el tope de importación, para poder avisar de que se superó. */
const MAX_PARSED_ROWS = 202;
/** Ninguna tabla se acerca a este ancho; millones de celdas vacías bloquean la API varios segundos. */
const MAX_COLUMNS = 300;

export interface UploadedSpreadsheet {
  buffer: Buffer;
  originalname?: string;
}

/**
 * Límites de toda subida multipart: un archivo de hasta 5 MB y campos de texto acotados.
 * Se registran una vez en SharedCrudModule y valen para cada `AnyFilesInterceptor()`.
 */
export const UPLOAD_OPTIONS = {
  limits: { fileSize: UPLOAD_MAX_BYTES, files: 1, fields: 20, parts: 21, fieldNameSize: 100, fieldSize: 1024 * 1024 },
  fileFilter: (
    _request: unknown,
    file: { originalname: string },
    callback: (error: Error | null, accept: boolean) => void,
  ) => {
    if (hasAllowedExtension(file.originalname)) return callback(null, true);
    return callback(new BadRequestException('Solo se aceptan archivos Excel (.xlsx, .xls) o CSV.'), false);
  },
};

function hasAllowedExtension(filename: string): boolean {
  const lower = filename.toLowerCase();
  return ALLOWED_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/** El navegador declara el tipo que quiere; lo que decide es el contenido. */
function looksLikeSpreadsheet({ buffer, originalname = '' }: UploadedSpreadsheet): boolean {
  const name = originalname.toLowerCase();
  if (name.endsWith('.xlsx')) return buffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  if (name.endsWith('.xls')) return buffer.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]));
  return name.endsWith('.csv') && !buffer.includes(0);
}

/** Filas de la primera hoja. Un contenido que no es una planilla responde 400, no 500. */
export function readSpreadsheetRows(file: UploadedSpreadsheet): Record<string, unknown>[] {
  if (!looksLikeSpreadsheet(file)) {
    throw new BadRequestException('El contenido del archivo no corresponde a un Excel o CSV válido.');
  }
  if (file.originalname?.toLowerCase().endsWith('.xlsx')) assertZipExpandsWithin(file.buffer, EXPANDED_MAX_BYTES);
  if (file.originalname?.toLowerCase().endsWith('.csv')) assertReasonableWidth(file.buffer);

  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(file.buffer, {
      type: 'buffer',
      cellDates: false,
      cellFormula: false,
      sheetRows: MAX_PARSED_ROWS,
    });
  } catch {
    throw new BadRequestException('No se pudo leer el archivo. Guárdalo de nuevo como Excel o CSV.');
  }
  const sheet = workbook.Sheets[workbook.SheetNames[0] ?? ''];
  if (!sheet) throw new BadRequestException('El archivo no contiene hojas para importar.');
  if (XLSX.utils.decode_range(sheet['!ref'] ?? 'A1').e.c >= MAX_COLUMNS) throw tooWide();
  return XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '', raw: false });
}

/** Cuenta separadores de las filas que se van a leer, antes de que cada uno se vuelva una celda. */
function assertReasonableWidth(buffer: Buffer): void {
  let rows = 0;
  let separators = 0;
  for (const byte of buffer) {
    if (byte === 0x0a && (rows += 1) >= MAX_PARSED_ROWS) return;
    // coma, punto y coma, tabulador
    if ((byte === 0x2c || byte === 0x3b || byte === 0x09) && (separators += 1) > MAX_COLUMNS * MAX_PARSED_ROWS) {
      throw tooWide();
    }
  }
}

function tooWide(): BadRequestException {
  return new BadRequestException(`El archivo tiene más de ${MAX_COLUMNS} columnas. Usa la plantilla de importación.`);
}
