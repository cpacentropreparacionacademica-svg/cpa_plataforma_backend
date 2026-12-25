import { deflateRawSync } from 'zlib';
import * as XLSX from 'xlsx';
import { readSpreadsheetRows } from './spreadsheet-file.util';

/** ZIP mínimo de una parte. `declaredSize` permite mentir sobre el tamaño real, como haría un atacante. */
function zipOf(content: Buffer, declaredSize = content.length): Buffer {
  const name = Buffer.from('xl/worksheets/sheet1.xml');
  const data = deflateRawSync(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(declaredSize, 22);
  local.writeUInt16LE(name.length, 26);
  const directory = Buffer.alloc(46);
  directory.writeUInt32LE(0x02014b50, 0);
  directory.writeUInt16LE(8, 10);
  directory.writeUInt32LE(data.length, 20);
  directory.writeUInt32LE(declaredSize, 24);
  directory.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(directory.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return Buffer.concat([local, name, data, directory, name, end]);
}

describe('Lectura de planillas', () => {
  const rows = Array.from({ length: 150 }, (_, index) => ({ nombre: `Ñandú ${index}`, orden: String(index) }));
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), 'Hoja');

  it.each(['xlsx', 'xls', 'csv'] as const)('lee un %s normal completo', (type) => {
    const buffer = XLSX.write(workbook, { type: 'buffer', bookType: type, compression: true }) as Buffer;
    expect(readSpreadsheetRows({ buffer, originalname: `Lista.${type.toUpperCase()}` })).toEqual(rows);
  });

  it.each([undefined, 10])('rechaza sin abrirlo un xlsx pequeño que se expande demasiado (declara %p)', (declared) => {
    const buffer = zipOf(Buffer.alloc(40 * 1024 * 1024, 97), declared);
    expect(buffer.length).toBeLessThan(100 * 1024);
    expect(() => readSpreadsheetRows({ buffer, originalname: 'a.xlsx' })).toThrow('demasiado grande al abrirlo');
  });

  it.each(['el método de compresión', 'la cantidad de partes'])(
    'mide lo mismo que abre aunque el archivo se contradiga en %s',
    (field) => {
      const buffer = zipOf(Buffer.alloc(40 * 1024 * 1024, 97));
      const signature = field === 'la cantidad de partes' ? [0x50, 0x4b, 0x05, 0x06] : [0x50, 0x4b, 0x01, 0x02];
      buffer.writeUInt16LE(0, buffer.lastIndexOf(Buffer.from(signature)) + 10);
      expect(() => readSpreadsheetRows({ buffer, originalname: 'a.xlsx' })).toThrow('demasiado grande al abrirlo');
    },
  );

  it('rechaza un CSV de millones de columnas y un xlsx cortado', () => {
    const wide = Buffer.alloc(1024 * 1024, ',');
    expect(() => readSpreadsheetRows({ buffer: wide, originalname: 'a.csv' })).toThrow('columnas');
    const complete = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    expect(() => readSpreadsheetRows({ buffer: complete.subarray(0, 3000), originalname: 'a.xlsx' })).toThrow();
  });
});
