import * as XLSX from 'xlsx';
import { conciliarAparte, leerAparte } from '../../../src/modules/contabilidad/conciliacion/aparte';
import { leerExtracto } from '../../../src/modules/contabilidad/conciliacion/extracto/leer';
import { conciliar } from '../../../src/modules/contabilidad/conciliacion/motor/motor';
import { ItemLibro, LineaBanco } from '../../../src/modules/contabilidad/conciliacion/motor/tipos';
import { AJENOS } from './revision.formatos';
import { acierta, crearMundo, entradaDe, Mundo, Numeracion, Real } from './revision.mundo';

jest.setTimeout(120000);

const NUMERACIONES: Numeracion[] = ['CORRELATIVO', 'POR_FECHA', 'LETRAS', 'DIARIO', 'CUENTA'];
const leer = (contenido: Buffer) => leerExtracto({ contenido, guardado: null, hoy: '2026-12-31' });

describe('Un segundo generador, ajeno al que se usó para escribir las reglas', () => {
  it.each(NUMERACIONES)('numeración %s: ningún «seguro» que otro dato desmienta', (numeracion) => {
    const suma = { parejas: 0, seguras: 0, propuestas: 0, acertadas: 0, inevitables: 0 };
    const falsas: string[] = [];
    for (let semilla = 1; semilla <= Number(process.env.MUNDOS ?? 60); semilla += 1) {
      const mundo = crearMundo(semilla * 7919, numeracion);
      suma.parejas += new Set(mundo.verdad.values()).size;
      for (const p of conciliar(entradaDe(mundo)).propuestas) {
        if (!p.banco.length) continue;
        const bien = acierta(p, mundo);
        suma.propuestas += 1;
        if (bien) suma.acertadas += 1;
        if (p.nivel !== 'SEGURO') continue;
        suma.seguras += 1;
        if (bien) continue;
        // Copiaron el número exacto de otro pago igual: con esos datos nadie podría notarlo.
        if (p.libro.every((id) => mundo.copiados.has(id))) suma.inevitables += 1;
        else falsas.push(`semilla ${semilla}: ${p.razones.join('; ')}`);
      }
    }
    if (process.env.MEDIR) console.log(numeracion, suma);
    expect(falsas).toEqual([]);
    expect(suma.inevitables / suma.parejas).toBeLessThan(0.003);
    expect(suma.acertadas / suma.parejas).toBeGreaterThan(0.75);
  });

  it.each(AJENOS)('lee sin equivocarse: $nombre', (formato) => {
    for (const numeracion of NUMERACIONES) {
      for (let semilla = 1; semilla <= 8; semilla += 1) {
        const { banco } = crearMundo(semilla, numeracion);
        const { lectura, dudas, comprobado } = leer(formato.escribir(banco));
        expect({ dudas, comprobado, errores: lectura.errores, saltos: lectura.saltos }).toEqual({
          dudas: [],
          comprobado: true,
          errores: [],
          saltos: [],
        });
        const datos = (m: Omit<LineaBanco, 'id'> & { saldo: number | null }) => [
          m.fecha,
          m.importe,
          m.saldo,
          m.referencia,
          m.detalle?.replace(/\s+/g, ' ').trim(),
        ];
        expect(lectura.movimientos.map(datos)).toEqual(banco.map(datos));
      }
    }
  });
});

describe('Lo que no puede ser seguro', () => {
  const linea = (id: string, referencia: string, detalle: string, fecha = '2026-06-01'): Real => ({
    id,
    fecha,
    importe: 4000,
    referencia,
    detalle,
    saldo: 0,
  });
  const cobro = (id: string, referencia: string, persona = '1', fecha = '2026-06-01'): ItemLibro => ({
    id,
    fecha,
    clase: 'ASIENTO',
    id_documento: id,
    numero: null,
    importe: 4000,
    glosa: null,
    respaldos: [{ referencia, importe: 4000 }],
    personas: [persona],
    qr: true,
    revierte: null,
  });
  const alias = [{ id: '1', nombres: 'Ana', apellidos: 'Roca Peña', rol: 'alumno' as const }];
  const vacio: Mundo = { banco: [], libro: [], alias, pagadores: [], verdad: new Map(), copiados: new Set() };
  const niveles = (cambios: Partial<Mundo>) =>
    conciliar(entradaDe({ ...vacio, ...cambios })).propuestas.map(({ nivel, banco }) => [nivel, banco.length]);

  it('un número que el banco usa en varios pagos: se proponen de a uno, para que alguien los mire', () => {
    const banco = [linea('1', '100013', 'QR'), linea('2', '100013', 'QR', '2026-06-05')];
    const libro = [cobro('a', '100013'), cobro('b', '100013', '2', '2026-06-05')];
    expect(niveles({ banco, libro })).toEqual([
      ['PROBABLE', 1],
      ['PROBABLE', 1],
    ]);
    expect(niveles({ banco: banco.slice(0, 1), libro: libro.slice(0, 1) })).toEqual([['SEGURO', 1]]);
  });

  it('el banco nombra a alguien que CPA no conoce y no comparte ni un apellido', () => {
    const libro = [cobro('a', '7300451')];
    const con = (detalle: string, extra: Partial<Mundo> = {}) =>
      niveles({ banco: [linea('1', '7300451', detalle)], libro, ...extra })[0][0];
    expect(con('TRANSF DE HUGO TERRAZAS')).toBe('PROBABLE');
    expect(con('TRANSF DE HUGO ROCA')).toBe('SEGURO');
    expect(con('ABONO QR')).toBe('SEGURO');
    const regla = { id: '1', patron: 'hugo terrazas', id_persona: '1' };
    // Una sola vez pudo ser un error del que confirmó.
    expect(con('TRANSF DE HUGO TERRAZAS', { pagadores: [{ ...regla, veces: 1 }] })).toBe('PROBABLE');
    expect(con('TRANSF DE HUGO TERRAZAS', { pagadores: [{ ...regla, veces: 2 }] })).toBe('SEGURO');
  });

  it('las palabras que el banco repite en casi todo no son el nombre de nadie', () => {
    const banco = [1, 2, 3, 4, 5].map((n) => linea(String(n), `730045${n}`, 'SERVICIO EDUCATIVO ACADEMIA'));
    const libro = [1, 2, 3, 4, 5].map((n) => cobro(`l${n}`, `730045${n}`));
    expect(niveles({ banco: banco.slice(0, 5), libro })).toEqual(banco.map(() => ['SEGURO', 1]));
  });
});

describe('Archivos difíciles', () => {
  it.each(['Total del día', 'SUBTOTAL', 'Saldo anterior', 'Totales por página 2'])(
    '«%s» con fecha e importe no es un movimiento',
    (texto) => {
      const csv = `Fecha;Referencia;Detalle;Importe\n01/06/2026;1;QR;40,00\n01/06/2026;;${texto};40,00\n13/06/2026;2;TOTAL PLAY SRL;-9,00`;
      const { lectura } = leer(Buffer.from(csv));
      expect(lectura.movimientos.map(({ importe }) => importe)).toEqual([4000, -900]);
      expect(lectura.omitidas).toBe(1);
    },
  );

  it('dos columnas de fecha y veinte mil filas se leen en un momento', () => {
    const filas = Array.from(
      { length: 19_990 },
      (_, i) => `${10 + (i % 19)}/06/2026;${10 + (i % 19)}/06/2026;${i};QR;40`,
    );
    const inicio = performance.now();
    leer(Buffer.from(['Fecha;Fecha valor;Referencia;Detalle;Importe', ...filas].join('\n')));
    expect(performance.now() - inicio).toBeLessThan(8000);
  });

  it('cientos de hojas o un rango enorme se rechazan sin recorrerlos', async () => {
    const libro = XLSX.utils.book_new();
    for (let i = 0; i < 40; i += 1) XLSX.utils.book_append_sheet(libro, XLSX.utils.aoa_to_sheet([[1]]), `h${i}`);
    const muchas = XLSX.write(libro, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    await expect(leerAparte({ contenido: muchas, guardado: null, hoy: '2026-12-31' })).rejects.toMatchObject({
      status: 400,
      response: { error: { code: 'ARCHIVO_NO_VALIDO', field: 'archivo' } },
    });
    const hoja = XLSX.utils.aoa_to_sheet([['Fecha']]);
    hoja.AZ9000 = { t: 's', v: 'x' };
    hoja['!ref'] = 'A1:AZ9000';
    const ancho = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(ancho, hoja, 'a');
    expect(() => leer(XLSX.write(ancho, { type: 'buffer', bookType: 'xlsx' }) as Buffer)).toThrow(/40 columnas/);
  });

  it('en otro hilo da lo mismo, y quien atiende no se queda esperando', async () => {
    const mundos = Array.from({ length: 12 }, (_, i) => crearMundo(i + 1, 'LETRAS'));
    const juntar = <T extends { id: string }>(listas: T[][]) =>
      listas.flatMap((lista, i) => lista.map((x) => ({ ...x, id: `${i}-${x.id}` })));
    const entrada = entradaDe({
      ...mundos[0],
      banco: juntar(mundos.map(({ banco }) => banco)),
      libro: juntar(mundos.map(({ libro }) => libro)).map((item) => ({ ...item, id_documento: item.id })),
    });
    let latidos = 0;
    const reloj = setInterval(() => (latidos += 1), 5);
    const aparte = await conciliarAparte(entrada);
    clearInterval(reloj);
    expect(aparte).toEqual(conciliar(entrada));
    expect(latidos).toBeGreaterThan(5);
  });
});
