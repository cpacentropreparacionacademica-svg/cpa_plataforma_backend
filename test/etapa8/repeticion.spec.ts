import { clasesDe, correrDia, describir, Regla, sesionesDe, Turno } from '../../src/modules/registros/dominio/sesiones';

const MARTES: Turno = { dia: 'martes', desde: '08:00', hasta: '10:00' };
const JUEVES: Turno = { dia: 'jueves', desde: '08:00', hasta: '10:00' };
const DOMINGO: Turno = { dia: 'domingo', desde: '09:00', hasta: '11:00' };
const regla = (cambios: Partial<Regla> = {}): Regla => ({
  ...{ turnos: [MARTES], cadaSemanas: 1, fin: '2027-12-31', tras: null, sin: [] },
  ...cambios,
});
const fechas = (r: Regla, desde = '2027-03-01') => clasesDe(r, desde).map(({ fecha }) => fecha);

it('cada 2 semanas cuenta desde la semana en que empieza, de lunes a domingo', () => {
  expect(fechas(regla({ cadaSemanas: 2, fin: '2027-03-31' }))).toEqual(['2027-03-02', '2027-03-16', '2027-03-30']);
  // Empieza un miércoles: el martes de esa semana ya pasó y el siguiente no toca.
  expect(fechas(regla({ cadaSemanas: 2, turnos: [MARTES, JUEVES], tras: 3 }), '2027-03-03')).toEqual([
    ...['2027-03-04', '2027-03-16', '2027-03-18'],
  ]);
  // El domingo cierra la semana del lunes anterior, no abre la siguiente.
  expect(fechas(regla({ cadaSemanas: 2, turnos: [DOMINGO], tras: 2 }))).toEqual(['2027-03-07', '2027-03-21']);
  expect(fechas(regla({ cadaSemanas: 2, base: '2027-03-08', tras: 2 }))).toEqual(['2027-03-09', '2027-03-23']);
});

it('tras N clases cuenta las reales: un feriado saltado no resta', () => {
  expect(fechas(regla({ tras: 3, sin: ['2027-03-09'] }))).toEqual(['2027-03-02', '2027-03-16', '2027-03-23']);
  expect(fechas(regla({ tras: 0 }))).toEqual([]);
});

it('sin repetición da lo mismo que antes', () => {
  const antes = (turnos: Turno[], inicio: string, fin: string, sin: string[]) => {
    const dias = ['lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];
    const salen = [];
    for (let dia = Date.parse(inicio); dia <= Date.parse(fin); dia += 86_400_000) {
      const fecha = new Date(dia).toISOString().slice(0, 10);
      const turno = turnos.find((uno) => uno.dia === dias[new Date(dia).getUTCDay() - 1]);
      if (turno && !sin.includes(fecha)) salen.push({ fecha, desde: turno.desde, hasta: turno.hasta });
    }
    return salen;
  };
  for (const [inicio, fin] of [
    ...[
      ['2026-12-20', '2027-03-15'],
      ['2027-02-28', '2027-02-28'],
      ['2028-02-01', '2029-01-31'],
    ],
  ]) {
    const sin = ['2027-01-05', '2028-02-29'];
    expect(sesionesDe([MARTES, JUEVES], inicio, fin, sin)).toEqual(antes([MARTES, JUEVES], inicio, fin, sin));
  }
});

it('corre los días y lo dice en palabras', () => {
  expect([correrDia('domingo', 1), correrDia('lunes', -1), correrDia('jueves', 14)]).toEqual([
    ...['lunes', 'domingo', 'jueves'],
  ]);
  const base = { turnos: [MARTES, JUEVES], fin: '2027-03-31' };
  expect(describir({ ...base, cadaSemanas: 1, tras: null })).toBe(
    'Cada semana: martes y jueves de 08:00 a 10:00, hasta el 31/03/2027',
  );
  expect(describir({ ...base, turnos: [MARTES, DOMINGO], cadaSemanas: 2, tras: 12 })).toBe(
    'Cada 2 semanas: martes de 08:00 a 10:00; domingo de 09:00 a 11:00, 12 clases',
  );
});
