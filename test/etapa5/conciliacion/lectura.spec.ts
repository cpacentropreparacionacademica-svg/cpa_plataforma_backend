import * as XLSX from 'xlsx';
import { leerArchivo } from '../../../src/modules/contabilidad/conciliacion/extracto/celdas';
import { aplicarGuardado, reconocer } from '../../../src/modules/contabilidad/conciliacion/extracto/formato';
import { interpretar } from '../../../src/modules/contabilidad/conciliacion/extracto/lectura';
import {
  compararConGuardados,
  Guardado,
  huellaDeMovimiento,
  numerarOcurrencias,
} from '../../../src/modules/contabilidad/conciliacion/extracto/repetidos';
import {
  detectarDecimal,
  leerFecha,
  leerImporte,
} from '../../../src/modules/contabilidad/conciliacion/extracto/valores';

const leer = (contenido: string | Buffer) => {
  const { filas } = leerArchivo(Buffer.from(contenido as Buffer));
  const { formato, dudas, verificado } = reconocer(filas);
  return { filas, formato, dudas, verificado, ...interpretar(filas, formato) };
};
const excel = (filas: unknown[][], tipo: XLSX.BookType = 'xlsx') => {
  const libro = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(libro, XLSX.utils.aoa_to_sheet(filas), 'Hoja');
  return XLSX.write(libro, { type: 'buffer', bookType: tipo }) as Buffer;
};
const TITULOS = 'Fecha;Referencia;Detalle;Abono;Cargo;Saldo';

describe('Extracto — importes y fechas', () => {
  it.each([
    ['1.234,56', ',', 123456],
    ['1,234.56', '.', 123456],
    ['Bs 1.234,5', ',', 123450],
    ['(Bs 80,00)', ',', -8000],
    ['80.00-', '.', -8000],
    ['80.00 DB', '.', -8000],
    ['80.00CR', '.', 8000],
    ['-Bs 80', '.', -8000],
    ['.50', '.', 50],
    ['', '.', null],
    ['-', '.', null],
    ['1.234,56', '.', undefined],
    ['12.345', '.', undefined],
    ['1,23,456.00', '.', undefined],
    ['80 y pico', '.', undefined],
    ['1e5', '.', undefined],
  ] as const)('«%s» con «%s»', (texto, decimal, centimos) => {
    expect(leerImporte({ texto }, decimal)).toBe(centimos);
  });

  it('un número de Excel con más de dos decimales no se redondea en silencio', () => {
    expect(leerImporte({ texto: '', numero: 80.1 }, '.')).toBe(8010);
    expect(leerImporte({ texto: '', numero: 80.125 }, '.')).toBeUndefined();
  });

  it('deduce el separador decimal, y avisa cuando nada lo aclara', () => {
    expect(detectarDecimal(['40,00', '1.250,00'])).toEqual({ decimal: ',', seguro: true });
    expect(detectarDecimal(['40', '1,250.00'])).toEqual({ decimal: '.', seguro: true });
    expect(detectarDecimal(['1.250'])).toEqual({ decimal: ',', seguro: false });
  });

  it.each([
    ['05/06/2026', 'DMA', '2026-06-05'],
    ['05/06/2026', 'MDA', '2026-05-06'],
    ['2026-06-05 14:20:11', 'DMA', '2026-06-05'],
    ['5-jun-26', 'DMA', '2026-06-05'],
    ['20260605', 'DMA', '2026-06-05'],
    ['31/02/2026', 'DMA', null],
    ['13/13/2026', 'DMA', null],
    ['total', 'DMA', null],
  ] as const)('fecha «%s» en %s', (texto, orden, fecha) => {
    expect(leerFecha({ texto }, orden)).toBe(fecha);
  });
});

describe('Extracto — filas', () => {
  it('informa cada fila con problemas y no adivina', () => {
    const r = leer(
      [
        TITULOS,
        '05/06/2026;1001;Uno;40,00;;40,00',
        ';1002;Sin fecha;40,00;;80,00',
        '31/06/2026;1003;Día que no existe;40,00;;80,00',
        '06/06/2026;1004;Los dos;40,00;10,00;80,00',
        '07/06/2026;1005;Raro;cuarenta;;80,00',
        '25/12/2199;1006;Futuro;40,00;;80,00',
        '08/06/2026;1007;Bien;40,00;;80,00',
        ';;Totales;80,00;;',
      ].join('\n'),
    );
    expect(r.movimientos.map(({ fila }) => fila)).toEqual([2, 8]);
    expect(r.errores.map(({ fila }) => fila)).toEqual([3, 4, 5, 6, 7]);
    expect(r.errores[1].error).toContain('no es una fecha');
    expect(r.omitidas).toBe(1);
  });

  it('avisa si el saldo no sigue: puede faltar un movimiento', () => {
    const r = leer(
      [TITULOS, ...[40, 80, 200, 240, 280].map((s, i) => `0${i + 1}/06/2026;100${i};Pago;40,00;;${s},00`)].join('\n'),
    );
    expect(r.saltos).toEqual([{ fila: 4, esperado: 12000, encontrado: 20000 }]);
  });

  it('un cargo con el signo al revés que los demás se aparta para que alguien lo mire', () => {
    const filas = ['-10,00', '-20,00', '15,00', '-5,00'].map((c, i) => `0${i + 1}/06/2026;100${i};Cargo;;${c};`);
    const r = leer([TITULOS, '01/06/2026;999;Abono;40,00;;', ...filas].join('\n'));
    expect(r.errores).toMatchObject([{ fila: 5 }]);
    expect(r.movimientos.map(({ importe }) => importe)).toEqual([4000, -1000, -2000, -500]);
  });

  it('toma el periodo escrito en la portada', () => {
    const r = leer(['Periodo del 01/06/2026 al 30/06/2026;;;;;', TITULOS, '05/06/2026;1;Uno;40,00;;40,00'].join('\n'));
    expect([r.desde, r.hasta]).toEqual(['2026-06-01', '2026-06-30']);
  });

  it('una celda con fórmula en Excel es un error, no un importe', () => {
    const hoja = XLSX.utils.aoa_to_sheet([
      ['Fecha', 'Detalle', 'Importe'],
      ['05/06/2026', 'Uno', 40],
      ['06/06/2026', 'Dos', 40],
    ]);
    hoja.C3 = { t: 'n', f: 'C2*1000', v: 40000 };
    const libro = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(libro, hoja, 'Hoja');
    const r = leer(XLSX.write(libro, { type: 'buffer', bookType: 'xlsx' }) as Buffer);
    expect(r.movimientos).toHaveLength(1);
    expect(r.errores).toMatchObject([{ fila: 3, error: expect.stringContaining('fórmula') }]);
  });

  it('una referencia larga guardada como número conserva todas sus cifras', () => {
    const r = leer(
      excel([
        ['Fecha', 'Referencia', 'Detalle', 'Importe'],
        ['05/06/2026', 202606050001234, 'Uno', 40],
      ]),
    );
    expect(r.movimientos[0].referencia).toBe('202606050001234');
  });

  it('el formato confirmado se reconoce aunque las columnas cambien de lugar', () => {
    const uno = leer(`${TITULOS}\n05/06/2026;1;Uno;40,00;;40,00`);
    const { filas } = leerArchivo(
      Buffer.from('Portada;;;;;\nSaldo;Detalle;Cargo;Abono;Fecha;Referencia\n80,00;Dos;;40,00;06/06/2026;2'),
    );
    const formato = aplicarGuardado(filas, uno.formato);
    expect(formato).toMatchObject({
      fila_titulos: 1,
      columnas: { fecha: 4, referencia: 5, abono: 3, cargo: 2, saldo: 0, detalle: [1] },
    });
    expect(aplicarGuardado(leerArchivo(Buffer.from('Día;Monto\n06/06/2026;40')).filas, uno.formato)).toBeNull();
  });
});

describe('Extracto — archivos que no son lo que dicen', () => {
  it.each([
    ['vacío', Buffer.alloc(0), 'vacío'],
    ['PDF', Buffer.from('%PDF-1.7 …'), 'PDF'],
    ['binario', Buffer.from([1, 2, 0, 3, 4, 0]), 'no es un Excel'],
    ['ZIP que no es Excel', Buffer.from('PK\u0003\u0004basura'), ''],
    ['espacios', Buffer.from(' ;;; \n ;;; '), 'no tiene datos'],
    ['demasiadas filas', Buffer.from('a;b\n'.repeat(20_001)), '20000 filas'],
    ['demasiadas columnas', Buffer.from('a;'.repeat(500)), '40 columnas'],
  ])('%s', (_, contenido, mensaje) => {
    expect(() => leerArchivo(contenido)).toThrow(
      expect.objectContaining({ message: expect.stringContaining(mensaje) }),
    );
  });

  it('un archivo comprimido que se infla no llega a abrirse', () => {
    const grande = XLSX.utils.book_new();
    const filas = Array.from({ length: 5000 }, () => ['y'.repeat(20_000)]);
    XLSX.utils.book_append_sheet(grande, XLSX.utils.aoa_to_sheet(filas), 'Hoja');
    const comprimido = XLSX.write(grande, { type: 'buffer', bookType: 'xlsx', compression: true }) as Buffer;
    expect(comprimido.length).toBeLessThan(5 * 1024 * 1024);
    expect(() => leerArchivo(comprimido)).toThrow();
  });

  it('el HTML no se ejecuta ni deja etiquetas, y no se cuelga aunque esté mal hecho', () => {
    const r = leer(
      '<table><tr><th>Fecha</th><th>Detalle</th><th>Importe</th></tr><tr><td>05/06/2026</td><td><script>x</script><b>Pe&ntilde;a</b></td><td>40.00</td></tr></table>',
    );
    expect(r.movimientos[0].detalle).not.toMatch(/[<>]/);
    expect(r.movimientos[0].detalle).toContain('Peña');
    const inicio = Date.now();
    leerArchivo(Buffer.from(`<table>${'<tr><td>1<'.repeat(19_000)}${'<'.repeat(200_000)}`));
    expect(Date.now() - inicio).toBeLessThan(3000);
  });

  it('los textos se limpian de caracteres invisibles y se recortan', () => {
    const r = leer(`Fecha;Referencia;Detalle;Importe\n05/06/2026;12\u202e34;${'a'.repeat(900)};40.00`);
    expect(r.movimientos[0].referencia).toBe('12 34');
    expect((r.movimientos[0].detalle as string).length).toBeLessThanOrEqual(300);
  });
});

describe('Extracto — repetidos', () => {
  const mov = (fila: number, detalle: string, saldo: number | null, fecha = '2026-06-05', importe = 4000) => ({
    fila,
    fecha,
    importe,
    referencia: null,
    detalle,
    saldo,
  });
  const guardar = (lista: Array<ReturnType<typeof mov>>): Guardado[] => {
    const { filas } = compararConGuardados(lista, []);
    const ocurrencias = numerarOcurrencias(filas, []);
    return filas.map((f, i) => ({ ...f, id: String(i), ocurrencia: ocurrencias[i] }));
  };
  const estados = (lista: Array<ReturnType<typeof mov>>, previos: Guardado[]) =>
    compararConGuardados(lista, previos).filas.map(({ estado }) => estado);

  it('dos pagos iguales del mismo día son dos', () => {
    const dos = [mov(2, 'QR', null), mov(3, 'QR', null)];
    const previos = guardar(dos);
    expect(previos.map(({ ocurrencia }) => ocurrencia)).toEqual([1, 2]);
    expect(estados(dos, previos)).toEqual(['REPETIDO', 'REPETIDO']);
    expect(estados([...dos, mov(4, 'QR', null)], previos)).toEqual(['REPETIDO', 'REPETIDO', 'NUEVO']);
  });

  it('con saldo se sabe cuál es cuál, aunque el corte caiga en medio del día', () => {
    const previos = guardar([mov(2, 'QR', 4000), mov(3, 'QR', 8000)]);
    expect(estados([mov(2, 'QR', 8000), mov(3, 'QR', 12000)], previos)).toEqual(['REPETIDO', 'DUDOSO']);
    expect(estados([mov(2, 'QR', 4000), mov(3, 'QR', 8000), mov(4, 'QR', 12000)], previos)).toEqual([
      'REPETIDO',
      'REPETIDO',
      'NUEVO',
    ]);
  });

  it('el banco reescribe el detalle: mismo saldo, mismo movimiento', () => {
    expect(estados([mov(2, 'QR de Ana', 4000)], guardar([mov(2, 'QR', 4000)]))).toEqual(['REPETIDO']);
    expect(estados([mov(2, 'QR de Ana', null)], guardar([mov(2, 'QR', null)]))).toEqual(['DUDOSO']);
  });

  it('sin saldo, medio día no se da por repetido', () => {
    const previos = guardar([mov(2, 'QR', null), mov(3, 'Otro', null)]);
    expect(estados([mov(2, 'QR', null)], previos)).toEqual(['DUDOSO']);
  });

  it('la huella no depende de mayúsculas, tildes ni espacios', () => {
    expect(huellaDeMovimiento(mov(1, 'Pago  de JOSÉ', null))).toBe(huellaDeMovimiento(mov(9, 'pago de jose', 5)));
  });
});
