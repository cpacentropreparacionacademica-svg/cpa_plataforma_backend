import { randomUUID } from 'crypto';
import { unico } from '../etapa1/datos';
import { Fila } from '../etapa1/entorno';
import { crearEscenario, Escenario, LUNES } from '../etapa3/agenda';

jest.setTimeout(240000);

let s: Escenario;
beforeAll(async () => {
  s = await crearEscenario('registros_agenda');
});
afterAll(() => s?.e.cerrar());

const enviar = (tarea: string, cuerpo: Fila, usuario: number) =>
  s.e.llamar('post', `registros/${tarea}`, cuerpo, { usuario, clave: randomUUID() });
const curso = (dia: string, desde: string, hasta: string, usa: Fila) => ({
  curso: { nombre: unico('Curso'), cupo: 5 },
  precio: '100',
  fecha_inicio: LUNES,
  fecha_fin: '2027-03-20',
  horario: [{ dia, desde, hasta }],
  ...usa,
});

it('un curso no se abre sobre una cita del tutor o del aula, y dice cuál es', async () => {
  await s.crear({ fecha: '2027-03-08' });
  for (const [campo, id] of Object.entries({ id_tutor: s.tutorAna, id_aula: s.aula })) {
    const { status, body } = await enviar('curso', curso('lunes', '16:00', '18:00', { [campo]: id }), s.coordinacion);
    expect([status, body.error.code, body.error.field]).toEqual([409, 'HORARIO_OCUPADO', campo]);
    expect(body.message).toContain('08/03/2027 a las 15:00');
  }
  const pegado = curso('lunes', '16:30', '18:00', { id_tutor: s.tutorAna, id_aula: s.aula });
  expect((await enviar('curso', pegado, s.coordinacion)).status).toBe(201);
});

it('un horario bloqueado se señala; un feriado se avisa y no impide', async () => {
  await s.e.sql(
    `INSERT INTO servicios_educativos.bloqueo_agenda (id_tutor, inicio, fin, motivo)
     VALUES ($1, '2027-03-12 09:00', '2027-03-12 12:00', 'Permiso')`,
    [s.tutorBeto],
  );
  await s.e.sql(`INSERT INTO servicios_educativos.feriado (fecha, nombre) VALUES ('2027-03-19', 'Feriado de prueba')`);
  const viernes = (usa: Fila) => enviar('curso', curso('viernes', '08:00', '10:00', usa), s.coordinacion);
  const { status, body } = await viernes({ id_tutor: s.tutorBeto });
  expect([status, body.error.code, body.error.field]).toEqual([409, 'HORARIO_OCUPADO', 'id_tutor']);
  expect(body.message).toContain('ese horario bloqueado el 12/03/2027');
  const libre = await viernes({ id_tutor: s.tutorAna });
  expect(libre.status).toBe(201);
  expect(libre.body.data.avisos).toEqual([expect.stringContaining('19/03/2027 es feriado (Feriado de prueba)')]);
});

it('curso y cita a la vez: queda uno solo', async () => {
  for (const hora of [10, 11, 12, 13]) {
    const [desde, hasta] = [`${hora}:00`, `${hora + 1}:00`];
    const cita = s.cita({
      id_tutor: s.tutorBeto,
      id_aula: s.aula2,
      fecha: '2027-03-03',
      hora_inicio: desde,
      hora_fin: hasta,
    });
    const envios = await Promise.all([
      enviar('curso', curso('miercoles', desde, hasta, { id_tutor: s.tutorBeto }), s.coordinacion),
      s.e.llamar('post', 'agenda/citas', cita, { usuario: s.coordinacion, clave: randomUUID() }),
    ]);
    expect(envios.map(({ status }) => status).sort()).toEqual([201, 409]);
  }
});

it('el pago por hora del tutor queda en el general y fijarlo pide su permiso', async () => {
  const tutor = { tipo_estudiante_especialidad: 'UNIVERSITARIO' };
  const persona = () => ({ nombres: unico('Docente'), apellidos: 'Prueba' });
  await s.e.sql(`DELETE FROM seguridad.rol_permiso WHERE id_permiso =
    (SELECT id_permiso FROM seguridad.permiso WHERE codigo = 'SERVICIOS_EDUCATIVOS.TARIFA_CLASE.UPDATE')`);
  const general = await enviar('tutor', { persona: persona(), tutor }, s.administracion);
  expect([general.status, general.body.data.pago_por_hora]).toEqual([201, '25.00']);
  const propio = await enviar(
    'tutor',
    { persona: persona(), tutor: { ...tutor, pago_por_hora: '40' } },
    s.administracion,
  );
  expect([propio.status, propio.body.error.field]).toEqual([403, 'tutor.pago_por_hora']);
});
