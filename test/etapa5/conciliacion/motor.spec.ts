import { Presupuesto, sumasExactas } from '../../../src/modules/contabilidad/conciliacion/motor/combinaciones';
import { conciliar } from '../../../src/modules/contabilidad/conciliacion/motor/motor';
import { patronDeConcepto } from '../../../src/modules/contabilidad/conciliacion/motor/nombres';
import { Alias, Entrada, ItemLibro, LineaBanco } from '../../../src/modules/contabilidad/conciliacion/motor/tipos';

let n = 0;
const banco = (fecha: string, importe: number, detalle = '', referencia: string | null = null): LineaBanco => ({
  id: `b${(n += 1)}`,
  fecha,
  importe,
  detalle,
  referencia,
});
const libro = (
  fecha: string,
  importe: number,
  personas: string[] = [],
  referencia?: string,
  extra: Partial<ItemLibro> = {},
): ItemLibro => {
  const id = `l${(n += 1)}`;
  return {
    id,
    clase: 'ASIENTO',
    id_documento: `d${id}`,
    numero: null,
    fecha,
    importe,
    glosa: null,
    respaldos: referencia ? [{ referencia, importe }] : [],
    personas,
    qr: true,
    revierte: null,
    ...extra,
  };
};
const ALIAS: Alias[] = [
  { id: 'ana', nombres: 'Ana María', apellidos: 'Rojas Peña', rol: 'alumno' },
  { id: 'luis', nombres: 'Luis', apellidos: 'Rojas Peña', rol: 'alumno' },
  { id: 'ana', nombres: 'Marta', apellidos: 'Peña Vaca', rol: 'padre o tutor del alumno', compartido: true },
  { id: 'luis', nombres: 'Marta', apellidos: 'Peña Vaca', rol: 'padre o tutor del alumno', compartido: true },
  { id: 'sofia', nombres: 'Sofía', apellidos: 'Mamani Choque', rol: 'alumno' },
];
const correr = (b: LineaBanco[], l: ItemLibro[], extra: Partial<Entrada> = {}) =>
  conciliar({
    banco: b,
    libro: l,
    alias: ALIAS,
    pagadores: [],
    conceptos: [],
    usadas: new Set(),
    feriados: new Set(),
    ventana: 7,
    hasta: '2026-06-30',
    dias_aviso: 3,
    ...extra,
  });

describe('Motor — seguro', () => {
  it('misma referencia y monto, aunque venga con ceros y guiones', () => {
    const [b, l] = [banco('2026-06-08', 4000, '', '000-4021 337'), libro('2026-06-05', 4000, ['ana'], '4021337')];
    const { propuestas, avisos } = correr([b], [l]);
    expect(propuestas).toMatchObject([{ nivel: 'SEGURO', banco: [b.id], libro: [l.id], empate: false }]);
    expect(propuestas[0].razones).toEqual([
      'La referencia es la misma',
      'Mismo monto: Bs 40,00',
      '3 días después, con fin de semana o feriado en medio',
    ]);
    expect(avisos).toEqual([]);
  });

  it('un QR que paga a dos hermanos con la misma referencia', () => {
    const l = [libro('2026-06-05', 4000, ['ana'], '4021337'), libro('2026-06-05', 6000, ['luis'], '4021337')];
    expect(correr([banco('2026-06-05', 10000, '', '4021337')], l).propuestas).toMatchObject([
      { nivel: 'SEGURO', libro: [l[0].id, l[1].id] },
    ]);
  });

  it('final de la referencia y nombre', () => {
    const l = libro('2026-06-05', 4000, ['ana'], '21337');
    const b = banco('2026-06-05', 4000, 'QR DE ROJAS PENA ANA', '4021337');
    expect(correr([b], [l]).propuestas).toMatchObject([{ nivel: 'SEGURO' }]);
  });

  it('un asiento y su reverso se anulan entre sí; el traspaso interno también', () => {
    const original = libro('2026-06-05', 4000);
    const reverso = libro('2026-06-06', -4000, [], undefined, { revierte: original.id_documento });
    const sale = libro('2026-06-07', -9000);
    const entra = libro('2026-06-07', 9000, [], undefined, { id_documento: sale.id_documento });
    const { propuestas } = correr([], [original, reverso, sale, entra]);
    expect(propuestas.map(({ nivel, tipo }) => [nivel, tipo])).toEqual([
      ['SEGURO', 'ANULADO_EN_LIBRO'],
      ['SEGURO', 'ANULADO_EN_LIBRO'],
    ]);
  });
});

describe('Motor — nunca seguro', () => {
  const nivel = (b: LineaBanco[], l: ItemLibro[], extra?: Partial<Entrada>) =>
    correr(b, l, extra).propuestas.map((p) => [p.nivel, p.empate]);

  it('solo el nombre, aunque sea completo y del mismo día', () => {
    const b = banco('2026-06-05', 4000, 'ANA MARIA ROJAS PENA');
    expect(nivel([b], [libro('2026-06-05', 4000, ['ana'])])).toEqual([['PROBABLE', false]]);
  });
  it('un empate', () => {
    const l = [libro('2026-06-05', 4000, ['ana']), libro('2026-06-05', 4000, ['ana'])];
    const { propuestas } = correr([banco('2026-06-05', 4000, 'ANA ROJAS')], l);
    expect(propuestas).toMatchObject([{ nivel: 'PROBABLE', empate: true, alternativas: [{ libro: [l[1].id] }] }]);
  });
  it('una referencia corta, una repetida en otro cobro o una de hace un mes', () => {
    const uno = (ref: string, fechaBanco: string, extra?: Partial<Entrada>) =>
      nivel([banco(fechaBanco, 4000, '', ref)], [libro('2026-06-01', 4000, [], ref)], extra);
    expect(uno('4021', '2026-06-01')).toEqual([['PROBABLE', false]]);
    expect(uno('4021337', '2026-06-01', { usadas: new Set(['4021337']) })).toEqual([['PROBABLE', false]]);
    expect(uno('4021337', '2026-06-30')).toEqual([['PROBABLE', false]]);
  });
  it('la referencia coincide pero el banco nombra a otra persona conocida', () => {
    const l = [libro('2026-06-05', 4000, ['ana'], '4021337'), libro('2026-06-05', 4000, ['sofia'], '4021339')];
    const { propuestas } = correr([banco('2026-06-05', 4000, 'SOFIA MAMANI CHOQUE', '4021337')], l);
    expect(propuestas[0]).toMatchObject({ nivel: 'PROBABLE' });
    expect(propuestas[0].razones.join()).toContain('mal copiada');
  });
  it('lo aprendido y las sumas', () => {
    const pagadores = [{ id: '1', patron: 'pedro tercero', id_persona: 'ana', veces: 4 }];
    const b = banco('2026-06-05', 4000, 'QR DE PEDRO TERCERO');
    const { propuestas } = correr([b], [libro('2026-06-05', 4000, ['ana'])], { pagadores });
    expect(propuestas).toMatchObject([{ nivel: 'PROBABLE' }]);
    expect(propuestas[0].razones).toContain('Ese nombre ya pagó por este alumno 4 veces');
    const dos = [libro('2026-06-04', 4000, ['ana']), libro('2026-06-05', 6000, ['luis'])];
    expect(correr([banco('2026-06-05', 10000, 'MARTA PENA VACA')], dos).propuestas).toMatchObject([
      { nivel: 'PROBABLE', libro: expect.arrayContaining([dos[0].id, dos[1].id]) },
    ]);
  });
});

describe('Motor — otros casos', () => {
  it('varios abonos para un solo cobro', () => {
    const b = [banco('2026-06-05', 2500, 'ANA ROJAS PENA'), banco('2026-06-06', 5500, 'ROJAS ANA')];
    expect(correr(b, [libro('2026-06-05', 8000, ['ana'])]).propuestas).toMatchObject([
      { nivel: 'PROBABLE', banco: expect.arrayContaining([b[0].id, b[1].id]) },
    ]);
  });
  it('con muchas opciones iguales no adivina: solo cuenta cuántas hay', () => {
    const l = Array.from({ length: 8 }, () => libro('2026-06-05', 4000));
    const { propuestas, sin_pareja } = correr([banco('2026-06-05', 4000, 'QR')], l);
    expect(propuestas).toEqual([]);
    expect(sin_pareja.banco[0].candidatos).toBe(8);
  });
  it('reconoce tildes y una letra equivocada, sin confundir a Mario con María', () => {
    const l = [libro('2026-06-05', 4000, ['sofia'])];
    const [suya] = correr([banco('2026-06-05', 4000, 'SOFIA MAMNI CHOQUE')], l).propuestas;
    expect(suya.razones.join()).toContain('nombra a «Sofía Mamani Choque»');
    const alias: Alias[] = [{ id: 'maria', nombres: 'María', apellidos: 'Pérez Gómez', rol: 'alumno' }];
    const b = banco('2026-06-05', 4000, 'MARIO PEREZ GOMEZ');
    const [par] = correr([b], [libro('2026-06-05', 4000, ['maria'])], { alias }).propuestas;
    expect(par.nivel).toBe('PROBABLE');
  });
  it('sugiere asientos por lo aprendido y por las palabras, solo con el signo que corresponde', () => {
    const conceptos = [{ id: '7', patron: 'seguro desgravamen', clase: 'OTRO', id_cuenta: '99' }];
    const b = [
      banco('2026-06-05', -300, 'ITF 0.3%'),
      banco('2026-06-05', -1500, 'SEGURO DE DESGRAVAMEN 06'),
      banco('2026-06-05', 900, 'COMISION'),
    ];
    expect(correr(b, [], { conceptos }).asientos).toMatchObject([
      { id_movimiento_banco: b[0].id, clase: 'ITF', id_cuenta: null },
      { id_movimiento_banco: b[1].id, clase: 'OTRO', id_cuenta: '99', id_regla: '7' },
    ]);
    expect(patronDeConcepto('Seguro de desgravamen 06')).toBe(patronDeConcepto('SEGURO DE DESGRAVAMEN 07/2026'));
  });
  it('una declaración por confirmar no se empareja: avisa que el dinero llegó', () => {
    const l = libro('2026-06-05', 4000, ['ana'], '4021337', { clase: 'DECLARACION' });
    expect(correr([banco('2026-06-05', 4000, '', '4021337')], [l]).propuestas).toMatchObject([
      { nivel: 'PROBABLE', tipo: 'POR_CONFIRMAR' },
    ]);
  });
  it('la búsqueda de sumas tiene un límite', () => {
    const muchos = Array.from({ length: 60 }, (_, i) => ({ id: String(i), importe: 1001 + i * 2 }));
    const inicio = Date.now();
    const { completa } = sumasExactas(muchos, 5000, new Presupuesto(1_000_000));
    expect(completa).toBe(false);
    expect(Date.now() - inicio).toBeLessThan(500);
  });
});

describe('Motor — avisos', () => {
  const tipos = (b: LineaBanco[], l: ItemLibro[], extra?: Partial<Entrada>) =>
    correr(b, l, extra).avisos.map(({ tipo }) => tipo);

  it('el QR no llegó, según los días que se esperan y hasta dónde hay extracto', () => {
    const l = [libro('2026-06-28', 4000, ['ana'], '4021337')];
    expect(tipos([], l)).toEqual([]);
    expect(tipos([], l, { dias_aviso: 2 })).toEqual(['QR_SIN_LLEGAR']);
    expect(tipos([], l, { dias_aviso: 1, hasta: null })).toEqual([]);
  });
  it('monto distinto, comprobante usado dos veces y depósito duplicado', () => {
    const l = (ref: string, importe = 4000) => libro('2026-06-05', importe, ['ana'], ref);
    expect(tipos([banco('2026-06-05', 3000, '', '4021337')], [l('4021337')])).toEqual(['MONTO_DISTINTO']);
    expect(tipos([banco('2026-06-05', 4000, '', '4021337')], [l('4021337'), l('4021337')])).toContain(
      'REFERENCIA_REPETIDA',
    );
    const dos = [banco('2026-06-05', 4000, 'ANA ROJAS', '4021337'), banco('2026-06-05', 4000, 'ANA ROJAS', '4021390')];
    expect(tipos(dos, [l('4021337')])).toEqual(['POSIBLE_DUPLICADO']);
    expect(tipos([], [l('4021337')], { usadas: new Set(['4021337']) })).toEqual(['REFERENCIA_REPETIDA']);
  });
});
