import * as XLSX from 'xlsx';
import type { Real } from './revision.mundo';

/** Extractos como los descargan bancos distintos, escritos al revisar y sin mirar los otros siete. */
export interface FormatoAjeno {
  nombre: string;
  escribir(lineas: Real[]): Buffer;
}
type Fila = Array<string | number | null>;

const cifras = (centimos: number) => (Math.abs(centimos) / 100).toFixed(2);
const conMiles = (centimos: number, miles: string, decimal: string) => {
  const [entero, resto] = cifras(centimos).split('.');
  return `${centimos < 0 ? '-' : ''}${entero.replace(/\B(?=(\d{3})+$)/g, miles)}${decimal}${resto}`;
};
const coma = (centimos: number) => conMiles(centimos, '.', ',');
const punto = (centimos: number) => conMiles(centimos, ',', '.');
const [debe, haber] = [
  (l: Real, como: (n: number) => string) => (l.importe < 0 ? como(-l.importe) : ''),
  (l: Real, como: (n: number) => string) => (l.importe > 0 ? como(l.importe) : ''),
];
const partes = (l: Real) => l.fecha.split('-');
const dma = (l: Real, separador = '/') => partes(l).reverse().join(separador);
const deExcel = (l: Real) => (Date.parse(`${l.fecha}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86_400_000;
const partida = (lineas: Real[]) => lineas[0].saldo - lineas[0].importe;

function libro(filas: Fila[], combinadas: string[] = [], retoque?: (hoja: XLSX.WorkSheet) => void): Buffer {
  const hoja = XLSX.utils.aoa_to_sheet(filas);
  hoja['!merges'] = combinadas.map((rango) => XLSX.utils.decode_range(rango));
  retoque?.(hoja);
  const archivo = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    archivo,
    XLSX.utils.aoa_to_sheet([['Estimado cliente'], ['Banco inventado']]),
    'Portada',
  );
  XLSX.utils.book_append_sheet(archivo, hoja, 'Movimientos');
  return XLSX.write(archivo, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

export const AJENOS: FormatoAjeno[] = [
  {
    nombre: 'Excel con títulos en dos filas y celdas combinadas',
    escribir: (lineas) =>
      libro(
        [
          ['EXTRACTO DE CUENTA CORRIENTE'],
          ['Cliente:', 'CENTRO INVENTADO', null, 'Moneda:', 'BOLIVIANOS'],
          [],
          ['Fecha', 'Descripción', 'Nro. Documento', 'Movimientos', null, 'Saldo'],
          [null, null, null, 'Débito', 'Crédito', null],
          ['', 'SALDO ANTERIOR', '', '', '', partida(lineas) / 100],
          ...lineas.map((l) => [
            dma(l),
            l.detalle,
            l.referencia,
            l.importe < 0 ? -l.importe / 100 : null,
            l.importe > 0 ? l.importe / 100 : null,
            l.saldo / 100,
          ]),
        ],
        ['A1:F1', 'A4:A5', 'B4:B5', 'C4:C5', 'D4:E4', 'F4:F5'],
      ),
  },
  {
    nombre: 'CSV Latin-1, coma decimal, año corto y subtotal por día',
    escribir: (lineas) => {
      const filas = ['Período del 01/06/2026 al 30/06/2026', 'Fecha;Código;Glosa;Débitos Bs;Créditos Bs;Saldo Bs'];
      lineas.forEach((l, i) => {
        const fecha = `${partes(l)[2]}-${partes(l)[1]}-26`;
        filas.push([fecha, l.referencia, l.detalle, debe(l, coma), haber(l, coma), coma(l.saldo)].join(';'));
        if (lineas[i + 1]?.fecha === l.fecha) return;
        const delDia = lineas.filter(({ fecha: f }) => f === l.fecha);
        const suma = (signo: number) =>
          delDia.filter((x) => Math.sign(x.importe) === signo).reduce((a, x) => a + Math.abs(x.importe), 0);
        filas.push(`${fecha};;Total del día;${coma(suma(-1))};${coma(suma(1))};${coma(l.saldo)}`);
      });
      return Buffer.from(filas.join('\r\n'), 'latin1');
    },
  },
  {
    nombre: 'Excel con fecha en número, un importe con signo y lo último primero',
    escribir: (lineas) =>
      libro(
        [
          ['N°', 'Fecha Operación', 'Hora', 'Nro. Transacción', 'Concepto', 'Importe', 'Saldo Contable'],
          ...[...lineas]
            .reverse()
            .map((l, i) => [i + 1, deExcel(l), '10:15:00', l.referencia, l.detalle, l.importe / 100, l.saldo / 100]),
        ],
        [],
        (hoja) => {
          for (let f = 1; hoja[`B${f + 1}`]; f += 1) hoja[`B${f + 1}`].z = 'dd/mm/yyyy';
        },
      ),
  },
  {
    nombre: 'CSV con comas y comillas, mes escrito y columna D/C',
    escribir: (lineas) =>
      Buffer.from(
        [
          'FECHA,DESCRIPCION,REFERENCIA,D/C,MONTO,SALDO',
          ...lineas.map((l) => {
            const fecha = `${partes(l)[2]}/Jun/2026`;
            const tipo = l.importe < 0 ? 'D' : 'C';
            return [
              fecha,
              `"${l.detalle}"`,
              l.referencia,
              tipo,
              `"${punto(Math.abs(l.importe))}"`,
              `"${punto(l.saldo)}"`,
            ];
          }),
        ].join('\n'),
      ),
  },
  {
    nombre: 'Tabla HTML con entidades, moneda en la celda y totales al pie',
    escribir: (lineas) => {
      const celda = (texto: string) => `<td class="c">${texto.replace(/&/g, '&amp;')}</td>`;
      const fila = (...celdas: string[]) => `<tr>${celdas.map(celda).join('')}</tr>`;
      const titulos =
        '<tr><th>Fecha</th><th>Descripci&oacute;n</th><th>Comprobante</th><th>Cargo</th><th>Abono</th><th>Saldo</th></tr>';
      const bs = (n: number) => `Bs ${coma(n)}`;
      const cuerpo = lineas.map((l) =>
        fila(dma(l), l.detalle ?? '', l.referencia ?? '', debe(l, bs), haber(l, bs), bs(l.saldo)),
      );
      const total = (signo: number) =>
        bs(lineas.filter((l) => l.importe * signo > 0).reduce((a, l) => a + Math.abs(l.importe), 0));
      const pie = fila('', 'TOTALES', '', total(-1), total(1), '');
      return Buffer.from(`<html><body><table border=1>${titulos}${cuerpo.join('\n')}${pie}</table></body></html>`);
    },
  },
  {
    nombre: 'Texto con tabuladores, fecha con hora y títulos repetidos por página',
    escribir: (lineas) => {
      const titulos = 'Fecha y Hora\tReferencia\tDetalle\tRetiros\tDepósitos\tSaldo';
      const filas = ['Cuenta terminada en 7766', titulos];
      lineas.forEach((l, i) => {
        if (i && i % 40 === 0) filas.push('', `Página ${i / 40 + 1}`, titulos);
        filas.push(
          [
            `${l.fecha} 10:15:00`,
            l.referencia,
            l.detalle,
            debe(l, punto) || '0.00',
            haber(l, punto) || '0.00',
            punto(l.saldo),
          ].join('\t'),
        );
      });
      return Buffer.from(filas.join('\n'));
    },
  },
  {
    nombre: 'Excel todo en texto, con saltos de línea en los títulos',
    escribir: (lineas) =>
      libro([
        [
          'Fecha\nMovimiento',
          'Fecha\nValor',
          'Agencia',
          'Descripción\nMovimiento',
          'Nro.\nReferencia',
          'Monto\nDébito',
          'Monto\nCrédito',
          'Saldo\nDisponible',
        ],
        ...lineas.map((l) => [
          dma(l, '-'),
          dma(l, '-'),
          'Central',
          l.detalle,
          l.referencia,
          debe(l, punto),
          haber(l, punto),
          punto(l.saldo),
        ]),
      ]),
  },
];
