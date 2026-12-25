import { BadRequestException } from '@nestjs/common';
import { inflateRawSync } from 'zlib';

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_ENTRY = 0x04034b50;
const DEFLATE = 8;
/** Una planilla normal tiene decenas de partes; cada una cuesta trabajo aunque esté vacía. */
const MAX_ENTRIES = 1000;

/**
 * Rechaza un ZIP cuyo contenido supere `maximumBytes` al descomprimirlo.
 *
 * El tamaño que declara el archivo lo escribe quien lo envía, así que se mide
 * descomprimiendo con tope: en cuanto se pasa, zlib se detiene.
 */
export function assertZipExpandsWithin(buffer: Buffer, maximumBytes: number): void {
  const invalid = new BadRequestException('No se pudo leer el archivo. Guárdalo de nuevo como Excel o CSV.');
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > buffer.length || buffer.readUInt32LE(end) !== END_OF_DIRECTORY) throw invalid;

  // El archivo repite estos datos en dos sitios; se usan los mismos que usa el lector de
  // planillas, porque si difieren se mediría algo distinto de lo que se va a abrir.
  const entries = buffer.readUInt16LE(end + 8);
  let position = buffer.readUInt32LE(end + 16);
  let remaining = maximumBytes;
  if (entries > MAX_ENTRIES) throw invalid;

  for (let index = 0; index < entries; index += 1) {
    if (position + 46 > buffer.length || buffer.readUInt32LE(position) !== DIRECTORY_ENTRY) throw invalid;
    const compressedSize = buffer.readUInt32LE(position + 20);
    const local = buffer.readUInt32LE(position + 42);
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== LOCAL_ENTRY) throw invalid;
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const deflated = buffer.readUInt16LE(local + 8) === DEFLATE;

    remaining -= deflated ? inflatedSize(buffer.subarray(start), remaining, invalid) : compressedSize;
    if (remaining < 0) throw tooLarge();
    position +=
      46 + buffer.readUInt16LE(position + 28) + buffer.readUInt16LE(position + 30) + buffer.readUInt16LE(position + 32);
  }
}

function inflatedSize(data: Buffer, remaining: number, invalid: BadRequestException): number {
  try {
    return inflateRawSync(data, { maxOutputLength: Math.max(1, remaining) }).length;
  } catch (error) {
    if ((error as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw tooLarge();
    throw invalid;
  }
}

function tooLarge(): BadRequestException {
  return new BadRequestException('El archivo es demasiado grande al abrirlo. Deja solo las filas que vas a importar.');
}
