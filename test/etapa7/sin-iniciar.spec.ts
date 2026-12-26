import type { Fila } from '../etapa1/entorno';
import { clave, LUNES } from '../etapa3/agenda';
import { crearCursos, Cursos } from './cursos';

jest.setTimeout(240000);

let s: Cursos;
beforeAll(async () => {
  s = await crearCursos('sin_iniciar');
});
afterAll(() => s?.e.cerrar());

const lista = (puerta: 'agenda' | 'tutor', usuario: number, que = 'por-regularizar') =>
  s.e.ok('get', `${puerta}/${que}`, undefined, { usuario }) as Promise<Fila>;

it('la que nadie inició se ve en coordinación y en su tutor; otro día la resuelve solo coordinación', async () => {
  const { id_cita } = await s.crear();
  await s.reloj(`${LUNES}T16:00:00`);
  expect(await lista('tutor', s.ana)).toEqual([]);
  await s.reloj(`${LUNES}T16:31:00`);
  const [suya] = (await lista('tutor', s.ana)) as Fila[];
  expect(suya).toMatchObject({ id_cita, estado: 'PROGRAMADA', sin_registrar: true, por_regularizar: false });
  expect(suya.acciones).toContain('NADIE_VINO');
  expect(await lista('tutor', s.beto)).toEqual([]);

  await s.reloj('2027-03-02T08:00:00');
  const [ayer] = (await lista('tutor', s.ana)) as Fila[];
  expect(ayer).toMatchObject({ id_cita, sin_registrar: true, acciones: [] });
  const [deCoordinacion] = (await lista('agenda', s.coordinacion)) as Fila[];
  expect(deCoordinacion.acciones).toEqual(expect.arrayContaining(['REGISTRAR', 'NADIE_VINO', 'CANCELAR']));

  await s.e.ok(
    'post',
    `agenda/citas/${id_cita}/cancelar`,
    { version: deCoordinacion.version, motivo: 'ERROR_AGENDA' },
    { usuario: s.coordinacion, clave: clave() },
  );
  expect(await lista('agenda', s.coordinacion)).toEqual([]);
});

it('las clases de curso sin asistencia avisan a quien las dicta y a coordinación', async () => {
  await s.curso();
  await s.reloj('2027-03-03T08:00:00');
  const [una] = (await lista('tutor', s.ana, 'cursos-sin-asistencia')) as Fila[];
  expect(una).toMatchObject({ fecha: '2027-03-02', hora_inicio: '08:00', tutor: { id: s.tutorAna } });
  expect(await lista('tutor', s.beto, 'cursos-sin-asistencia')).toEqual([]);
  expect(await lista('agenda', s.coordinacion, 'cursos-sin-asistencia')).toHaveLength(1);
});
