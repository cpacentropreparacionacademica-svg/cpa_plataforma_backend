import { crearPersona } from './datos';
import { crearEntorno, Entorno, Fila } from './entorno';

jest.setTimeout(180000);

const RUTA = 'onboarding/tutoriales/progreso';
let e: Entorno;
let ana: number;
let beto: number;

beforeAll(async () => {
  // Con permisos reales: basta la sesión, sin ningún permiso asignado.
  e = await crearEntorno('tutoriales', { permisosReales: true });
  [ana, beto] = [await crearPersona(e), await crearPersona(e)];
});
afterAll(() => e?.cerrar());

/** Lo que envía la pantalla (`toProgressDto`). */
const avance = (extra: Fila = {}) => ({
  tutorial_id: 'primeros-pasos',
  version: '1.2.0',
  estado: 'en_progreso',
  paso_actual_id: 'menu',
  paso_actual_indice: 2,
  fecha_inicio: '2026-07-10T12:00:00.000Z',
  fecha_fin: null,
  fecha_ultima_interaccion: '2026-07-10T12:05:00.000Z',
  repeticiones: 0,
  ...extra,
});
const guardar = (usuario: number, cuerpo: unknown, id = 'primeros-pasos') =>
  e.llamar('put', `${RUTA}/${id}`, cuerpo, { usuario });
const listar = async (usuario: number) => (await e.ok('get', RUTA, undefined, { usuario })) as Fila[];

it('sin avance devuelve una lista vacía; sin sesión, 401', async () => {
  expect(await listar(ana)).toEqual([]);
  expect((await e.llamar('get', RUTA, undefined, { usuario: null })).status).toBe(401);
});

it('guarda y devuelve lo mismo, y repetirlo no duplica', async () => {
  const respuestas = await Promise.all([1, 2, 3, 4].map(() => guardar(ana, avance())));
  expect(respuestas.map((r) => [r.status, r.body.data])).toEqual(Array(4).fill([200, avance()]));
  await guardar(ana, avance({ estado: 'completado', repeticiones: 1, fecha_fin: '2026-07-10T12:09:00.000Z' }));
  expect(await listar(ana)).toEqual([expect.objectContaining({ estado: 'completado', repeticiones: 1 })]);
});

it('cada usuario ve y reinicia solo lo suyo', async () => {
  await guardar(beto, avance({ id_persona: ana }));
  expect(await listar(beto)).toHaveLength(1);
  for (const ruta of [`${RUTA}/primeros-pasos`, `${RUTA}/primeros-pasos`, RUTA]) {
    expect((await e.llamar('delete', ruta, undefined, { usuario: beto })).status).toBe(204);
  }
  expect(await listar(beto)).toEqual([]);
  expect(await listar(ana)).toHaveLength(1);
});

it.each([
  ['estado', { estado: 'terminado' }],
  ['version', { version: '' }],
  ['version', { version: '1'.repeat(21) }],
  ['tutorial_id', { tutorial_id: 'otro' }],
  ['paso_actual_id', { paso_actual_id: 'x'.repeat(101) }],
  ['paso_actual_id', { paso_actual_id: { a: 1 } }],
  ['paso_actual_indice', { paso_actual_indice: -1 }],
  ['repeticiones', { repeticiones: 1.5 }],
  ['repeticiones', { repeticiones: 1e12 }],
  ['fecha_inicio', { fecha_inicio: 'ayer' }],
  ['fecha_fin', { fecha_fin: '2026-13-40T00:00:00Z' }],
])('rechaza %s inválido con 400 y el campo', async (campo, extra) => {
  const respuesta = await guardar(ana, avance(extra));
  expect([respuesta.status, respuesta.body.error.field]).toEqual([400, campo]);
});

it('rechaza un identificador con otra forma y un cuerpo que no es un objeto', async () => {
  expect((await guardar(ana, avance({ tutorial_id: undefined }), 'x'.repeat(101))).status).toBe(400);
  expect((await guardar(ana, avance({ tutorial_id: undefined }), encodeURIComponent('<b>'))).status).toBe(400);
  expect((await guardar(ana, [1])).status).toBe(400);
});

it('tiene un tope de tutoriales por persona, y los ya guardados se siguen actualizando', async () => {
  await e.sql(
    `INSERT INTO seguridad.tutorial_progreso (id_persona, tutorial_id, version, estado)
     SELECT $1, 't' || n, '1.0.0', 'pendiente' FROM generate_series(1, 200) n`,
    [beto],
  );
  expect((await guardar(beto, avance())).status).toBe(422);
  expect((await guardar(beto, avance({ tutorial_id: 't7' }), 't7')).status).toBe(200);
});

it('el tope también vale con muchos envíos a la vez', async () => {
  const persona = await crearPersona(e);
  const respuestas = await Promise.all(
    Array.from({ length: 230 }, (_, i) => guardar(persona, avance({ tutorial_id: `t${i}` }), `t${i}`)),
  );
  expect(respuestas.filter((r) => r.status === 200)).toHaveLength(200);
  expect(await listar(persona)).toHaveLength(200);
});
