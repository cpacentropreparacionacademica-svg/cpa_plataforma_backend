import { crearEstudiante } from '../etapa1/datos';
import { cerrarMes, error } from '../etapa4/cobros';
import { fijarHoy } from '../etapa5/comun';
import { crearCursos, Cursos } from './cursos';

jest.setTimeout(240000);

let s: Cursos;
const alumno = async () => String(await crearEstudiante(s.e));
beforeAll(async () => {
  s = await crearCursos('matricula_mes_cerrado');
});
afterEach(() => s.cuadra().finally(() => jest.useRealTimers()));
afterAll(() => s?.e.cerrar());

it('con el mes ya cerrado se devuelve, se observa y se corrige, y se asienta hoy', async () => {
  const id = await alumno();
  const curso = await s.curso();
  const { id_inscripcion } = await s.matricular(curso, id);
  const dc = await s.dc(id_inscripcion);
  expect((await s.confirmar(dc)).status).toBe(200);
  const clase = await s.dictar([{ id: await alumno(), efectivo: '105.00' }]);
  expect((await s.confirmar(clase)).status).toBe(200);
  await s.reloj('2027-06-20T09:00:00');
  fijarHoy('2027-06-20');
  await cerrarMes(s, `${dc.fecha.slice(0, 7)}-01`);
  const motivo = 'Eran 350';
  expect((await s.conta(`declaraciones/${dc.id}/devolver`, { motivo })).status).toBe(200);
  const { version_fila } = await s.dc(id_inscripcion);
  expect((await s.conta(`declaraciones/${dc.id}/observar`, { version_fila, motivo })).status).toBe(200);
  const vista = await s.ver(id_inscripcion);
  const cobro = { efectivo: '350', debe: '50' };
  const cuerpo = { version_fila: vista.cobro.version_fila, cobro };
  expect((await s.reg(`matriculas/${id_inscripcion}/corregir-cobro`, cuerpo)).status).toBe(200);
  const confirmada = await s.confirmar(await s.dc(id_inscripcion), { fecha_contable: '2027-06-20' });
  expect(confirmada.body.data).toMatchObject({ estado: 'CONFIRMADA', fecha_contable: '2027-06-20' });
  expect(await s.debe(id)).toBe('50.00');
  // La clase no tendría cómo corregirse: sigue confirmada, también si se revierte desde el libro.
  expect(error(await s.conta(`declaraciones/${clase.id}/devolver`, { motivo }))).toEqual([409, 'PERIODO_CERRADO']);
  const { id_asiento, estado } = await s.leer(`declaraciones/${clase.id}`);
  expect(error(await s.conta(`transaccion/${id_asiento}/revert`, { motivo }))).toEqual([409, 'PERIODO_CERRADO']);
  expect(estado).toBe('CONFIRMADA');
});
