import * as XLSX from 'xlsx';
import { MovimientoReal } from './mundo';

/** Siete bancos inventados. Ninguno copia el extracto de uno real. */
const SALDO_INICIAL = 1_234_550;
type ConSaldo = MovimientoReal & { saldo: number };
const conSaldo = (lista: MovimientoReal[]): ConSaldo[] => {
  let saldo = SALDO_INICIAL;
  return lista.map((m) => ({ ...m, saldo: (saldo += m.importe) }));
};
const miles = (centimos: number, punto: string, coma: string) => {
  const [entero, decimales] = (Math.abs(centimos) / 100).toFixed(2).split('.');
  return `${centimos < 0 ? '-' : ''}${entero.replace(/\B(?=(\d{3})+$)/g, punto)}${coma}${decimales}`;
};
const dma = (fecha: string, separador = '/') => fecha.split('-').reverse().join(separador);
const serie = (fecha: string) => Date.parse(`${fecha}T00:00:00Z`) / 86_400_000 + 25569;
const MESES = 'ENE,FEB,MAR,ABR,MAY,JUN,JUL,AGO,SEP,OCT,NOV,DIC'.split(',');

function libro(filas: unknown[][], tipo: 'xlsx' | 'biff8'): Buffer {
  const hoja = XLSX.utils.aoa_to_sheet(filas);
  const portada = XLSX.utils.aoa_to_sheet([['Banco inventado'], ['Reporte']]);
  const archivo = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(archivo, portada, 'Portada');
  XLSX.utils.book_append_sheet(archivo, hoja, 'Movimientos');
  return XLSX.write(archivo, { type: 'buffer', bookType: tipo }) as Buffer;
}
const fechaExcel = (fecha: string) => ({ t: 'n', v: serie(fecha), z: 'dd/mm/yyyy' });

export interface FormatoInventado {
  nombre: string;
  archivo: string;
  conSaldo: boolean;
  escribir: (movimientos: MovimientoReal[]) => Buffer;
}

export const FORMATOS: FormatoInventado[] = [
  {
    nombre: 'CSV con punto y coma, coma decimal, portada y totales',
    archivo: 'extracto.csv',
    conSaldo: true,
    escribir: (lista) => {
      const filas = conSaldo(lista).map((m) =>
        [
          dma(m.fecha),
          m.referencia,
          `"${m.detalle}"`,
          m.importe < 0 ? miles(-m.importe, '.', ',') : '',
          m.importe > 0 ? miles(m.importe, '.', ',') : '',
          miles(m.saldo, '.', ','),
        ].join(';'),
      );
      const total = `;;TOTALES;${miles(100, '.', ',')};${miles(100, '.', ',')};`;
      return Buffer.from(
        [
          'EXTRACTO DE CUENTA;;;;;',
          'Moneda: Bolivianos;;;;;',
          ';;;;;',
          'Fecha;Nro. Documento;Descripción;Débito;Crédito;Saldo',
          `;;SALDO ANTERIOR;;;${miles(SALDO_INICIAL, '.', ',')}`,
          ...filas,
          total,
        ].join('\r\n'),
        'latin1',
      );
    },
  },
  {
    nombre: 'Excel con fechas reales y columnas de abono y cargo',
    archivo: 'movimientos.xlsx',
    conSaldo: true,
    escribir: (lista) =>
      libro(
        [
          ['Movimientos de la cuenta'],
          [],
          ['Fecha', 'Hora', 'Agencia', 'Glosa', 'Referencia', 'Cargos', 'Abonos', 'Saldo disponible'],
          ...conSaldo(lista).map((m) => [
            fechaExcel(m.fecha),
            '10:20',
            'CENTRAL',
            m.detalle,
            Number(m.referencia),
            m.importe < 0 ? -m.importe / 100 : null,
            m.importe > 0 ? m.importe / 100 : null,
            m.saldo / 100,
          ]),
        ],
        'xlsx',
      ),
  },
  {
    nombre: 'Página HTML con nombre .xls, importe único y columna D/C',
    archivo: 'reporte.xls',
    conSaldo: true,
    escribir: (lista) =>
      Buffer.from(
        `<html><body><table><tr><td colspan=6>Banco &amp; Compa&ntilde;&iacute;a</td></tr>` +
          `<tr><th>Fecha Mov.</th><th>Tipo Movimiento</th><th>Comprobante</th><th>Concepto</th><th>Importe Bs.</th><th>Saldo Bs.</th></tr>` +
          conSaldo(lista)
            .map(
              (m) =>
                `<tr><td>${dma(m.fecha, '-')}</td><td>${m.importe < 0 ? 'D' : 'C'}</td><td>${m.referencia}</td><td>${m.detalle}</td><td>${miles(Math.abs(m.importe), ',', '.')}</td><td>${miles(m.saldo, ',', '.')}</td></tr>`,
            )
            .join('') +
          '</table></body></html>',
      ),
  },
  {
    nombre: 'Texto con tabulaciones, importe con signo, del último al primero y sin saldo',
    archivo: 'consulta.txt.csv',
    conSaldo: false,
    escribir: (lista) =>
      Buffer.from(
        [
          'Fecha y hora\tCódigo de transacción\tDetalle\tMonto',
          ...[...lista]
            .reverse()
            .map((m) => [`${m.fecha} 14:05:10`, m.referencia, m.detalle, miles(m.importe, ',', '.')].join('\t')),
        ].join('\n'),
      ),
  },
  {
    nombre: 'Excel antiguo con títulos equivocados: el saldo corrige débito y crédito',
    archivo: 'cuenta.xls',
    conSaldo: true,
    escribir: (lista) =>
      libro(
        [
          ['FECHA', 'DESCRIPCION', 'NRO', 'CREDITO', 'DEBITO', 'BALANCE'],
          ...conSaldo(lista).map((m) => [
            dma(m.fecha),
            m.detalle,
            m.referencia,
            m.importe < 0 ? -m.importe / 100 : 0,
            m.importe > 0 ? m.importe / 100 : 0,
            m.saldo / 100,
          ]),
        ],
        'biff8',
      ),
  },
  {
    nombre: 'CSV con comas y sin títulos',
    archivo: 'datos.csv',
    conSaldo: true,
    escribir: (lista) =>
      Buffer.from(
        conSaldo(lista)
          .map((m) =>
            [m.fecha, m.referencia, `"${m.detalle}"`, (m.importe / 100).toFixed(2), (m.saldo / 100).toFixed(2)].join(
              ',',
            ),
          )
          .join('\n'),
      ),
  },
  {
    nombre: 'UTF-16 con barras, mes en letras, «Bs» y cargos entre paréntesis',
    archivo: 'historial.csv',
    conSaldo: true,
    escribir: (lista) => {
      const fecha = (f: string) => `${f.slice(8)}-${MESES[Number(f.slice(5, 7)) - 1]}-${f.slice(2, 4)}`;
      const importe = (n: number) => (n < 0 ? `(Bs ${miles(-n, '.', ',')})` : `Bs ${miles(n, '.', ',')}`);
      const filas = [...conSaldo(lista)]
        .reverse()
        .map((m) => [fecha(m.fecha), m.detalle, m.referencia, importe(m.importe), importe(m.saldo)].join('|'));
      return Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from(['Fecha|Descripción|N° Operación|Valor|Saldo', ...filas].join('\r\n'), 'utf16le'),
      ]);
    },
  },
];
