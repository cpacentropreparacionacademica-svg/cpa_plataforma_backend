import { grupoDe, nombreCompleto } from '../../src/modules/registros/dominio/grupo';
import { DeudaPactada, proximaCuota } from '../../src/modules/registros/dominio/cuota';
import { Cuerpo } from '../../src/modules/registros/dominio/cuerpo';
import { sesionesDe } from '../../src/modules/registros/dominio/sesiones';

const DEUDA: DeudaPactada = {
  monto_inicial: 12000,
  saldo: 12000,
  tasa_anual: 12,
  tipo_tasa: 'SIMPLE',
  capitalizacion: null,
  plazo_meses: 12,
  tipo_calculo_cuotas: 'FRANCES',
  frecuencia_cuotas: 'MENSUAL',
  tipo_pago: 'VENCIDAS',
  tipo_primer_pago: 'INMEDIATA',
  anualidad_acordada: null,
  seguro_desgravamen_fijo: null,
  seguro_desgravamen_variable: null,
  cuotas_pagadas: 0,
};
const cuota = (cambios: Partial<DeudaPactada> = {}) => proximaCuota({ ...DEUDA, ...cambios });

describe('Próxima cuota', () => {
  it('cuota fija: 12 000 al 12 % en 12 meses son 1 066,19', () => {
    expect(cuota()).toEqual({ capital: 946.19, interes: 120, seguro: 0, total: 1066.19 });
  });
  it('capital fijo y solo intereses', () => {
    expect(cuota({ tipo_calculo_cuotas: 'ALEMAN' })).toMatchObject({ capital: 1000, interes: 120 });
    expect(cuota({ tipo_calculo_cuotas: 'AMERICANO' })).toMatchObject({ capital: 0, interes: 120 });
  });
  it('la última cuota salda exactamente lo que queda', () => {
    expect(cuota({ saldo: 1055.67, cuotas_pagadas: 11 })).toMatchObject({ capital: 1055.67, interes: 10.56 });
    expect(cuota({ tipo_calculo_cuotas: 'AMERICANO', cuotas_pagadas: 11 })).toMatchObject({ capital: 12000 });
  });
  it('sin interés, con seguro, por trimestre y con tasa compuesta', () => {
    expect(cuota({ tasa_anual: 0, seguro_desgravamen_fijo: 5 })).toEqual({
      capital: 1000,
      interes: 0,
      seguro: 5,
      total: 1005,
    });
    expect(cuota({ frecuencia_cuotas: 'TRIMESTRAL' })?.interes).toBe(360);
    expect(cuota({ tipo_tasa: 'COMPUESTA', capitalizacion: 'MENSUAL', frecuencia_cuotas: 'TRIMESTRAL' })?.interes).toBe(
      363.61,
    );
  });
  it('no inventa una cuota si está saldada o si el pacto no se puede calcular', () => {
    expect(cuota({ saldo: 0 })).toBeNull();
    expect(cuota({ tipo_pago: 'ANTICIPADAS' })).toBeNull();
    expect(cuota({ tipo_primer_pago: 'DIFERIDA' })).toBeNull();
    expect(cuota({ anualidad_acordada: 100 })).toBeNull();
  });
});

describe('Clases de un curso', () => {
  const turnos = [
    { dia: 'lunes' as const, desde: '08:00', hasta: '10:00' },
    { dia: 'miercoles' as const, desde: '15:00', hasta: '16:30' },
  ];
  it('pone una clase por cada día elegido, incluidos el primero y el último, y salta los días sin clases', () => {
    expect(sesionesDe(turnos, '2026-03-02', '2026-03-11', ['2026-03-04'])).toEqual([
      { fecha: '2026-03-02', desde: '08:00', hasta: '10:00' },
      { fecha: '2026-03-09', desde: '08:00', hasta: '10:00' },
      { fecha: '2026-03-11', desde: '15:00', hasta: '16:30' },
    ]);
  });
  it('no pone clases en un domingo que no se eligió', () => {
    expect(sesionesDe(turnos, '2026-03-01', '2026-03-01')).toEqual([]);
  });
});

describe('Lectura de lo enviado', () => {
  const cuerpo = Cuerpo.de({ total: '10.505', signo: '-1', nota: '  a   b ', id: '0', lista: [{ hora: '25:00' }] });
  const campo = (hacer: () => unknown) => {
    try {
      hacer();
    } catch (error) {
      return (error as { getResponse(): { error: { field: string } } }).getResponse().error.field;
    }
    return undefined;
  };
  it('rechaza decimales de más, signos e identificadores imposibles, nombrando el campo', () => {
    expect(campo(() => cuerpo.decimal('total'))).toBe('total');
    expect(cuerpo.decimal('total', { decimales: 3 })).toBe('10.505');
    expect(campo(() => cuerpo.decimal('signo'))).toBe('signo');
    expect(campo(() => cuerpo.id('id'))).toBe('id');
    expect(campo(() => cuerpo.lista('lista', 3)[0].hora('hora'))).toBe('lista.0.hora');
    expect(cuerpo.texto('nota', 10)).toBe('a b');
  });
});

it('el grupo se guarda con su curso delante, y se lee sin él', () => {
  const largo = 'Curso '.repeat(25).trim();
  for (const curso of ['Nivelación', largo]) {
    const completo = nombreCompleto(curso, 'Marzo 2027 · grupo 2');
    expect(completo.length).toBeLessThanOrEqual(150);
    expect(grupoDe(curso, completo)).toBe('Marzo 2027 · grupo 2');
  }
  expect(grupoDe('Nivelación', 'Grupo de la tarde')).toBe('Grupo de la tarde');
});
