import { sumarDias } from '../../src/modules/agenda/dominio/fechas';
import { crearEstudiante } from '../etapa1/datos';
import type { Fila } from '../etapa1/entorno';
import { error } from '../etapa4/cobros';
import { hecho } from '../etapa8/calendario';
import { clasesRaras } from './clases';

jest.setTimeout(300000);
const s = clasesRaras('raros_ingreso');
afterEach(() => s.cuadra());

const alumno = async () => String(await crearEstudiante(s.e));
const semana = (n: number) => sumarDias(s.dia, 7 * n);
/** Cuatro lunes de 08:00 a 10:00, Bs 400. */
const curso = (mas: Fila = {}) =>
  s.curso({
    ...{ horario: [{ dia: 'lunes', desde: '08:00', hasta: '10:00' }], fecha_inicio: s.dia, fecha_fin: semana(3) },
    ...mas,
  });
const grupo = async (de: string, mas: Fila = {}) => {
  const [{ producto }] = await s.e.sql(
    `SELECT id_producto_educativo::text AS producto FROM servicios_educativos.curso_version WHERE id_curso_version = $1`,
    [de],
  );
  const horario = [{ dia: 'lunes', desde: '14:00', hasta: '16:00' }];
  return curso({ curso: undefined, id_producto_educativo: producto, horario, ...mas });
};
const propuesta = async (idCurso: string, id: string) =>
  (
    await s.e.ok('get', `registros/matricula/opciones?id_estudiante=${id}&id_curso_version=${idCurso}`, undefined, {
      usuario: s.coordinacion,
    })
  ).proporcional;
const suya = async (id: string) => (await s.ver(id)).proporcional;
const observada = async (id: string) => {
  const { id: dc, version_fila } = await s.dc(id);
  expect((await s.conta(`declaraciones/${dc}/observar`, { version_fila, motivo: 'Corregir' })).status).toBe(200);
};
const corregir = async (id: string, cobro: Fila) =>
  s.reg(`matriculas/${id}/corregir-cobro`, { version_fila: (await s.ver(id)).cobro.version_fila, cobro });
/** Cancela desde la clase `n`, contando desde cero. */
const cortar = async (idCurso: string, n: number) => {
  const clases = await s.clases(idCurso);
  const r = hecho(await s.cancelar(clases[n].id, { alcance: 'SIGUIENTES' }));
  return r.matriculas_por_resolver as Fila[];
};
const DOS = { clases: 2, de: 4, precio_del_curso: '400.00', propuesto: '200.00' };
const media = { proporcional: true, efectivo: '200' };

it('la clase de esa mañana no le toca: la ficha, corregir y «por resolver» dicen lo que se propuso', async () => {
  const id = await curso();
  const quien = await alumno();
  await s.las('12:00:00', semana(1));
  expect(await propuesta(id, quien)).toEqual(DOS);
  const { id_inscripcion: suyo } = await s.matricular(id, quien, media);
  expect(await suya(suyo)).toEqual(DOS);
  await observada(suyo);
  // Los mismos Bs 200, escritos o no: ni error ni rebaja.
  expect(error(await corregir(suyo, { ...media, total_acordado: '200' }))).toEqual([200, undefined]);
  expect(await s.ver(suyo)).toMatchObject({
    precio: '200.00',
    rebaja: null,
    proporcional_clases: 2,
    proporcional_de: 4,
  });
  await s.las('12:00:00', semana(2));
  const [fila, ...mas] = await cortar(id, 3);
  expect(mas).toEqual([]);
  expect(fila).toMatchObject({ clases: 1, de: 4, pagado: '200.00', corresponde: '100.00' });
  expect(await suya(suyo)).toMatchObject({ clases: 1, de: 4, propuesto: '100.00' });
});

it('quien se matricula durante la clase la tiene, y un minuto después de terminar ya no', async () => {
  const id = await curso();
  await s.las('09:30:00', semana(1));
  const durante = await s.matricular(id, await alumno(), { proporcional: true, efectivo: '300' });
  await s.las('10:01:00', semana(1));
  const despues = await s.matricular(id, await alumno(), media);
  await s.las('12:00:00', semana(1));
  expect(await suya(durante.id_inscripcion)).toMatchObject({ clases: 3, de: 4 });
  expect(await suya(despues.id_inscripcion)).toEqual(DOS);
});

it('mover o cancelar clases, o cambiar el precio del curso, no cambia lo acordado', async () => {
  const id = await curso();
  await s.las('12:00:00', semana(1));
  const { id_inscripcion: suyo } = await s.matricular(id, await alumno(), media);
  const { id_inscripcion: entero } = await s.matricular(id, await alumno());
  await s.e.sql(`UPDATE servicios_educativos.curso_version SET precio_version = 500 WHERE id_curso_version = $1`, [id]);
  const clases = await s.clases(id);
  hecho(await s.mover(clases[2].id, { alcance: 'SIGUIENTES', cambios: { hora_inicio: '16:00', hora_fin: '18:00' } }));
  expect(await suya(suyo)).toEqual(DOS);
  hecho(await s.cancelar(clases[2].id));
  expect(await suya(suyo)).toEqual(DOS);
  await observada(suyo);
  expect(error(await corregir(suyo, media))).toEqual([200, undefined]);
  expect((await s.ver(suyo)).precio).toBe('200.00');
  // Se corta: ninguno llegó a tener una clase, y se dice sobre el precio de entonces.
  const lista = await cortar(id, 3);
  const de = (inscripcion: string) => lista.find(({ id_inscripcion }) => id_inscripcion === inscripcion);
  expect(de(suyo)).toMatchObject({ clases: 0, corresponde: '0.00' });
  expect(de(entero)).toMatchObject({ clases: 0, pagado: '400.00', corresponde: '0.00' });
  expect((await suya(entero)).precio_del_curso).toBe('400.00');
});

it('al cambiar de grupo conserva lo propuesto, y si ese grupo se corta cuentan las que tuvo en los dos', async () => {
  const id = await curso();
  const otro = await grupo(id);
  const { id_inscripcion: suyo } = await s.matricular(id, await alumno());
  await s.las('12:00:00', semana(1));
  hecho(await s.reg(`matriculas/${suyo}/cambiar-grupo`, { id_curso_version: otro, motivo: 'Le queda mejor' }));
  expect(await suya(suyo)).toBeNull();
  // Tuvo dos en su grupo, y la de esa tarde en el nuevo.
  await s.las('17:00:00', semana(1));
  const [fila] = await cortar(otro, 2);
  expect(fila).toMatchObject({ id_inscripcion: suyo, clases: 3, de: 4, corresponde: '300.00' });
});

it('quien vuelve con su mismo cobro conserva su ingreso; quien vuelve tras anularse entra de nuevo', async () => {
  const id = await curso();
  const [a, b] = [await alumno(), await alumno()];
  const { id_inscripcion: vuelve } = await s.matricular(id, a);
  const { id_inscripcion: anulada } = await s.matricular(id, b);
  hecho(await s.reg(`matriculas/${vuelve}/baja`, { motivo: 'Viaje' }));
  hecho(await s.reg(`matriculas/${anulada}/anular`, { motivo: 'Error' }));
  await s.las('12:00:00', semana(1));
  const otra = (id_estudiante: string, mas: Fila) =>
    s.reg('matricula', { id_curso_version: id, id_estudiante, ...mas });
  expect((await otra(a, { reincorporar: true })).status).toBe(201);
  expect(await suya(vuelve)).toBeNull();
  expect((await otra(b, { cobro: media })).status).toBe(201);
  expect(await suya(anulada)).toEqual(DOS);
});

it('una de antes, sin hora: la clase de ese día le toca, y al cobrarla queda fijo', async () => {
  const id = await curso();
  const quien = await alumno();
  const [{ suyo }] = await s.e.sql(
    `INSERT INTO servicios_educativos.inscripcion_curso (id_curso_version, id_estudiante, fecha_inscripcion)
     VALUES ($1, $2, $3) RETURNING id_inscripcion::text AS suyo`,
    [id, quien, semana(1)],
  );
  await s.las('12:00:00', semana(2));
  const TRES = { clases: 3, de: 4, precio_del_curso: '400.00', propuesto: '300.00' };
  expect(await suya(suyo)).toEqual(TRES);
  const cobro = { proporcional: true, efectivo: '300' };
  expect(error(await s.reg(`matriculas/${suyo}/cobro`, { cobro }))).toEqual([200, undefined]);
  await s.e.sql(`UPDATE servicios_educativos.curso_version SET precio_version = 500 WHERE id_curso_version = $1`, [id]);
  expect(await suya(suyo)).toEqual(TRES);
});
