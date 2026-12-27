import type { Fila } from '../etapa1/entorno';
import { Cobros, crearCobros } from './cobros';

jest.setTimeout(240000);

let s: Cobros;
beforeAll(async () => {
  s = await crearCobros('con_tema');
});
afterAll(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});

/** Lo que se cobra, se consume del paquete, se asienta y se le paga al tutor por una clase igual. */
it('cobrar, usar el paquete, asentar y pagar al tutor dan lo mismo con un tema que sin él', async () => {
  const [{ id: conTema, tema, subtema }] = await s.e.sql(
    `SELECT t.id_tree::text AS id, t.tema, t.subtema FROM servicios_educativos.materia_tree t
       JOIN servicios_educativos.materia_tree g ON g.nombre = t.nombre
      WHERE g.id_tree = $1 AND t.subtema <> 'General' ORDER BY t.id_tree LIMIT 1`,
    [s.materia],
  );
  const general = s.materia;
  const vuelta = async (materia: string, fecha: string, [a, b]: string[]) => {
    s.materia = materia;
    const paquete = await s.vender(a, { minutos: 420, precio: '100.00', efectivo: '100.00' });
    const declarada = await s.dictar(
      [
        { id: a, minutos_paquete: 90 },
        { id: b, efectivo: '105.00' },
      ],
      { fecha },
    );
    const propuesto = declarada.asiento_propuesto.lineas.map(({ debe, haber }: Fila) => [debe, haber]);
    const alumnos = declarada.alumnos.map(({ precio, efectivo, valor_paquete, costo_paquete }: Fila) => [
      ...[precio, efectivo, valor_paquete, costo_paquete],
    ]);
    const { status } = await s.confirmar(declarada);
    const { usados, disponibles, por_usar } = await s.leer(`paquetes/${paquete.id}`);
    const { total, clases } = await s.contaOk('liquidaciones', { id_tutor: s.tutorAna, desde: fecha, hasta: fecha });
    return { propuesto, alumnos, status, usados, disponibles, por_usar, total, clases: clases?.length };
  };
  try {
    const sinTema = await vuelta(general, '2027-03-01', s.alumnos.slice(0, 2));
    expect(sinTema).toMatchObject({ status: 200, usados: 90 });
    expect(await vuelta(conTema, '2027-03-02', s.alumnos.slice(2))).toEqual(sinTema);
  } finally {
    s.materia = general;
  }
  const mias = await s.e.ok('get', 'tutor/clases', undefined, { usuario: s.ana });
  const filas: Fila[] = mias.data ?? mias;
  expect(filas.filter((una) => una.tema === tema && una.subtema === subtema)).toHaveLength(1);
});
