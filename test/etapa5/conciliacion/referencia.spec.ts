import { leerArchivo } from '../../../src/modules/contabilidad/conciliacion/extracto/celdas';
import { reconocer } from '../../../src/modules/contabilidad/conciliacion/extracto/formato';

describe('Qué columna es la referencia', () => {
  const FILAS = [
    ['1', '7300451', 'QR', '40,00', '140,00'],
    ['2', '7300988', 'QR', '40,00', '180,00'],
    ['3', '7301522', 'QR', '40,00', '220,00'],
  ];
  const elegir = (titulos: string, filas = FILAS) => {
    const texto = [`Fecha;${titulos}`, ...filas.map((fila, i) => [`0${i + 1}/06/2026`, ...fila].join(';'))].join('\n');
    const { formato, dudas } = reconocer(leerArchivo(Buffer.from(texto)).filas);
    return [formato.columnas.referencia, dudas.includes('REFERENCIA')];
  };
  it.each([
    ['Nro.;Nro. Doc.;Detalle;Importe;Saldo', 2, false],
    ['Número;Comprobante;Detalle;Importe;Saldo', 2, false],
    ['Nro.;Código de operación;Detalle;Importe;Saldo', 2, false],
    ['Nro.;Observación;Detalle;Importe;Saldo', undefined, true],
  ])('%s', (titulos, columna, duda) => {
    expect(elegir(titulos)).toEqual([columna, duda]);
    expect(elegir(titulos, [...FILAS].reverse())).toEqual([columna, duda]);
  });
  it('si dos columnas sirven igual, lo pregunta; un «Nro.» con números de verdad vale', () => {
    const dos = FILAS.map(([, doc, ...resto], i) => [String(880100 + i * 37), doc, ...resto]);
    expect(elegir('Comprobante;Documento;Detalle;Importe;Saldo', dos)[1]).toBe(true);
    expect(elegir('Nro.;Nota;Detalle;Importe;Saldo', dos)).toEqual([1, false]);
  });
});
