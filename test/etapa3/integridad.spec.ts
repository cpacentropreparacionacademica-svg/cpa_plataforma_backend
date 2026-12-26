import { clave, crearCurso, crearEscenario, Escenario, LUNES } from './agenda';

jest.setTimeout(120000);

describe('La base no confía en quien escribe', () => {
  let s: Escenario;
  beforeAll(async () => {
    s = await crearEscenario('integridad');
  });
  afterAll(() => s?.e.cerrar());
  beforeEach(async () => {
    await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion,
      servicios_educativos.bloqueo_agenda CASCADE`);
    await s.e.sql(`DELETE FROM servicios_educativos.clase_por_hora`);
    await s.reloj(`${LUNES}T08:00:00`);
  });

  it('no se cambia de alumno, de cita ni de cargo una clase cerrada, ni se borra la ocupación', async () => {
    const cita = await s.crear();
    const otra = await s.crear({ hora_inicio: '18:00', hora_fin: '19:00', alumnos: [s.alumnos[1]] });
    await expect(
      s.e.sql(`UPDATE servicios_educativos.cita_estudiante SET id_cita = $1 WHERE id_cita = $2`, [
        otra.id_cita,
        cita.id_cita,
      ]),
    ).rejects.toThrow();
    await expect(s.e.sql(`DELETE FROM servicios_educativos.agenda_ocupacion`)).rejects.toThrow(/no se escribe a mano/);
    await s.reloj(`${LUNES}T15:00:00`);
    await s.e.ok('post', `tutor/citas/${cita.id_cita}/iniciar`, { version: 1 }, { usuario: s.ana, clave: clave() });
    for (const cambio of [`id_estudiante = ${s.alumnos[2]}`, `estado = 'RETIRADO'`]) {
      await expect(
        s.e.sql(`UPDATE servicios_educativos.cita_estudiante SET ${cambio} WHERE id_cita = $1`, [cita.id_cita]),
      ).rejects.toThrow(/solo cambian mientras/);
    }
  });

  it('siempre hay una regla vigente: la primera no se mueve ni se borra', async () => {
    const [primera] = await s.e.sql(
      `SELECT id_agenda_regla AS id FROM servicios_educativos.agenda_regla ORDER BY vigente_desde LIMIT 1`,
    );
    const { status } = await s.e.llamar(
      'patch',
      `servicios_educativos/agenda-regla/${primera.id}`,
      { vigente_desde: '2030-01-01' },
      { usuario: s.administracion },
    );
    expect(status).toBe(422);
    await expect(
      s.e.sql(`DELETE FROM servicios_educativos.agenda_regla WHERE id_agenda_regla = $1`, [primera.id]),
    ).rejects.toThrow();
    await s.crear();
  });

  it('una clase de curso tampoco se pone encima de un bloqueo', async () => {
    const bloqueo = { tipo: 'TUTOR', id_recurso: s.tutorAna, desde: `${LUNES}T10:00`, hasta: `${LUNES}T12:00` };
    await s.e.ok('post', 'agenda/bloqueos', { ...bloqueo, motivo: 'Viaje' }, { usuario: s.coordinacion });
    const curso = await crearCurso(s.e);
    const insertar = (hora: string, fin: string) =>
      s.e.sql(
        `INSERT INTO servicios_educativos.clase_curso (id_curso_version, id_tutor, fecha, hora_inicio_real, hora_fin_real)
           VALUES ($1, $2, $3, $4, $5)`,
        [curso, s.tutorAna, LUNES, hora, fin],
      );
    await expect(insertar('11:00', '13:00')).rejects.toThrow(/bloqueado/);
    await insertar('12:00', '13:00');
    await s.e.sql(`DELETE FROM servicios_educativos.clase_curso`);
  });
});
