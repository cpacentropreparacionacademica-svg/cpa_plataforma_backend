import { crearEstudiante } from '../etapa1/datos';
import { crearEscenario, Escenario } from './agenda';

jest.setTimeout(240000);

/** La agenda del tutor y «mis estudiantes» usan la misma regla: `vigente_hasta` es el primer día que ya no vale. */
describe('Vigencia de la asignación en la agenda del tutor', () => {
  let s: Escenario;
  beforeAll(async () => {
    s = await crearEscenario('asignacion');
  });
  afterAll(() => s?.e.cerrar());

  const asignar = (alumno: string, desde: number, hasta: number | null) =>
    s.e.sql(
      `INSERT INTO servicios_educativos.tutor_estudiante (id_tutor, id_estudiante, vigente_desde, vigente_hasta)
       VALUES ($1, $2, CURRENT_DATE + $3::int, CURRENT_DATE + $4::int)`,
      [s.tutorAna, alumno, desde, hasta],
    );
  /** Cuántas veces aparece en su lista, y qué responde al agendarlo. */
  const verYAgendar = async (alumno: string, hora: number) => {
    const ana = { usuario: s.ana };
    const mios = await s.e.ok('get', 'tutor/estudiantes?limit=100', undefined, ana);
    const cita = { ...s.cita({ alumnos: [alumno], hora_inicio: `${hora}:00`, hora_fin: `${hora + 1}:00` }) };
    delete cita.id_tutor;
    const { status, body } = await s.e.llamar('post', 'tutor/citas', cita, ana);
    return {
      mios: mios.filter(({ id }: { id: string }) => id === alumno).length,
      agendar: status < 300 ? 'sí' : body.error.code,
    };
  };
  const SI = { mios: 1, agendar: 'sí' };
  const NO = { mios: 0, agendar: 'REFERENCIA_INEXISTENTE' };

  it.each([
    ['termina mañana: hoy todavía vale', [[-30, 1]], SI, 12],
    ['termina hoy: ya no vale', [[-30, 0]], NO, 10],
    ['empieza mañana: todavía no vale', [[1, null]], NO, 11],
    ['terminó y se volvió a asignar desde hoy: aparece una sola vez', [[-30, 0], [0, null]], SI, 14], // prettier-ignore
    ['vale hoy y tiene otra para después: también una sola vez', [[-90, -60], [-30, 1], [1, null]], SI, 15], // prettier-ignore
  ] as Array<[string, Array<[number, number | null]>, object, number]>)('%s', async (_, periodos, esperado, hora) => {
    const alumno = String(await crearEstudiante(s.e));
    for (const [desde, hasta] of periodos) await asignar(alumno, desde, hasta);
    expect(await verYAgendar(alumno, hora)).toEqual(esperado);
  });
});
