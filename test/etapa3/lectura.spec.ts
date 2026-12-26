import { Fila } from '../etapa1/entorno';
import { crearCurso, crearEscenario, Escenario, LUNES } from './agenda';

jest.setTimeout(120000);

const SEMANA = 'desde=2027-03-01&hasta=2027-03-07';

describe('Leer la agenda, disponibilidad, bloqueos y feriados', () => {
  let s: Escenario;
  beforeAll(async () => {
    s = await crearEscenario('lectura');
  });
  afterAll(() => s?.e.cerrar());
  beforeEach(async () => {
    await s.reloj(`${LUNES}T08:00:00`);
    await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion,
      servicios_educativos.bloqueo_agenda, servicios_educativos.feriado, servicios_educativos.tutor_disponibilidad CASCADE`);
  });

  const leer = (ruta: string, usuario: number) => s.e.ok('get', ruta, undefined, { usuario });
  const quitar = (ruta: string, usuario: number) => s.e.llamar('delete', ruta, undefined, { usuario });
  const post = (ruta: string, cuerpo: Fila | undefined, usuario: number) =>
    s.e.llamar('post', ruta, cuerpo, { usuario });

  it('el tutor ve lo suyo; de los demás, solo que el aula está ocupada', async () => {
    const mia = await s.crear();
    const ajena = await s.crear({ id_tutor: s.tutorBeto, id_aula: s.aula2, alumnos: [s.alumnos[1]] });
    const agenda = await leer(`tutor/agenda?${SEMANA}`, s.ana);
    expect(agenda.citas.map((c: Fila) => c.id_cita)).toEqual([mia.id_cita]);
    expect(agenda.ocupacion_aulas).toEqual([
      { id_aula: s.aula2, fecha: LUNES, hora_inicio: '15:00', hora_fin: '16:30' },
    ]);
    expect(agenda.ahora).toBe('2027-03-01T12:00:00Z');
    for (const ruta of [`citas/${ajena.id_cita}`, `citas/${ajena.id_cita}/historial`]) {
      expect((await s.e.llamar('get', `tutor/${ruta}`, undefined, { usuario: s.ana })).status).toBe(404);
    }
    const ajenas = [
      ['patch', '', { version: 1, cambios: { motivo: 'EXAMEN' } }],
      ['post', '/cancelar', { version: 1, motivo: 'ERROR_AGENDA' }],
    ] as const;
    for (const [metodo, ruta, cuerpo] of ajenas) {
      expect((await s.e.llamar(metodo, `tutor/citas/${ajena.id_cita}${ruta}`, cuerpo, { usuario: s.ana })).status).toBe(
        404,
      );
    }
    const conTutor = await post('tutor/citas', s.cita(), s.ana);
    expect(conTutor.body.error).toMatchObject({ code: 'PARAMETRO_INVALIDO', field: 'id_tutor' });
  });

  it('coordinación, contador y auditoría ven a todos; las acciones dependen de quién mira', async () => {
    await s.crear();
    const acciones = async (usuario: number) => (await leer(`agenda/agenda?${SEMANA}`, usuario)).citas[0].acciones;
    expect(await acciones(s.contador)).toEqual([]);
    expect(await acciones(s.administracion)).toEqual(['EDITAR', 'REPROGRAMAR', 'CANCELAR', 'DESCONTAR']);
    expect(await acciones(s.coordinacion)).toEqual([
      ...['EDITAR', 'REPROGRAMAR', 'CANCELAR', 'INICIAR', 'NADIE_VINO', 'DESCONTAR'],
    ]);
    expect((await s.e.llamar('get', `agenda/agenda?${SEMANA}`, undefined, { usuario: s.ana })).status).toBe(403);
  });

  it('valida el rango y admite hasta 62 días', async () => {
    const pedir = (rango: string) =>
      s.e.llamar('get', `agenda/agenda?${rango}`, undefined, { usuario: s.coordinacion });
    expect((await pedir('desde=2027-03-01&hasta=2027-05-01')).status).toBe(200);
    expect((await pedir('desde=2027-03-01&hasta=2027-05-02')).body.error.code).toBe('PARAMETRO_INVALIDO');
    expect((await pedir('desde=2027-03-07&hasta=2027-03-01')).status).toBe(400);
    expect((await pedir('desde=ayer&hasta=2027-03-01')).body.error).toMatchObject({
      code: 'FECHA_INVALIDA',
      field: 'desde',
    });
  });

  it('los cambios desde el cursor: lo movido, lo que salió del rango y lo reasignado', async () => {
    const [a, b, c] = [
      await s.crear(),
      await s.crear({ hora_inicio: '09:00', hora_fin: '10:00' }),
      await s.crear({ hora_inicio: '11:00', hora_fin: '12:00' }),
    ];
    const { cursor } = await leer(`tutor/agenda?${SEMANA}`, s.ana);
    const cambios = (desde: string) => leer(`tutor/agenda/cambios?${SEMANA}&cursor=${desde}`, s.ana);
    expect(await cambios(cursor)).toMatchObject({ citas: [], retiradas: [], recargar: false, cursor });
    const mover = (cita: Fila, datos: Fila) =>
      s.e.ok('patch', `agenda/citas/${cita.id_cita}`, { version: 1, cambios: datos }, { usuario: s.coordinacion });
    await mover(a, { hora_inicio: '16:00', hora_fin: '17:00' });
    await mover(b, { fecha: '2027-03-15' });
    await mover(c, { id_tutor: s.tutorBeto });
    const nuevo = await cambios(cursor);
    expect(nuevo.citas.map((x: Fila) => [x.id_cita, x.hora_inicio])).toEqual([[a.id_cita, '16:00']]);
    expect(nuevo.retiradas.sort()).toEqual([b.id_cita, c.id_cita].sort());
    expect(await cambios(nuevo.cursor)).toMatchObject({ citas: [], retiradas: [] });
    await post('agenda/feriados', { fecha: '2027-03-05', nombre: 'Aniversario' }, s.coordinacion);
    expect((await cambios(nuevo.cursor)).recargar).toBe(true);
    expect((await cambios('999999999')).recargar).toBe(true);
  });

  it('un feriado avisa y deja agendar', async () => {
    const { status } = await post('agenda/feriados', { fecha: LUNES, nombre: 'Feriado de prueba' }, s.coordinacion);
    expect(status).toBe(201);
    expect((await post('agenda/feriados', { fecha: LUNES, nombre: 'Otra vez' }, s.coordinacion)).body.error.code).toBe(
      'DUPLICADO',
    );
    const vista = await s.e.ok('post', 'agenda/citas/revisar', s.cita(), { usuario: s.coordinacion });
    expect(vista).toMatchObject({
      total_clases: 1,
      precio_alumno: '105.00',
      choques: [],
      avisos: [{ tipo: 'FERIADO', mensaje: 'Feriado de prueba' }],
    });
    await s.crear();
    const [feriado] = (await leer('agenda/feriados?anio=2027', s.contador)) as unknown as Fila[];
    expect((await quitar(`agenda/feriados/${feriado.id}`, s.coordinacion)).status).toBe(204);
    expect(await leer('agenda/feriados', s.contador)).toEqual([]);
  });

  it('la disponibilidad avisa, se guarda con versión y rechaza tramos que se cruzan', async () => {
    const actual = await leer('tutor/disponibilidad', s.ana);
    const guardar = (tramos: Fila[], version: number) =>
      s.e.llamar('put', 'tutor/disponibilidad', { version, tramos }, { usuario: s.ana });
    const manana = { dia: 1, hora_inicio: '08:00', hora_fin: '12:00' };
    const cruzado = await guardar([manana, { dia: 1, hora_inicio: '11:00', hora_fin: '13:00' }], actual.version);
    expect(cruzado.body.error).toMatchObject({ code: 'TRAMOS_SE_CRUZAN', index: 1 });
    // Dos tramos que se tocan valen como uno.
    const { body } = await guardar([manana, { dia: 1, hora_inicio: '12:00', hora_fin: '16:00' }], actual.version);
    expect(body.data.version).toBe(actual.version + 1);
    expect((await guardar([], actual.version)).body.error.code).toBe('VERSION_DESACTUALIZADA');
    const avisos = async (datos: Fila) =>
      (await s.e.ok('post', 'agenda/citas/revisar', s.cita(datos), { usuario: s.coordinacion })).avisos.map(
        (a: Fila) => a.tipo,
      );
    expect(await avisos({ hora_inicio: '11:00', hora_fin: '13:00' })).toEqual([]);
    expect(await avisos({})).toEqual(['FUERA_DE_DISPONIBILIDAD']);
    await s.crear();
  });

  it('un bloqueo no cancela lo agendado, pero nada se agenda encima', async () => {
    const cita = await s.crear();
    const { body, status } = await post(
      'tutor/bloqueos',
      { tipo: 'TUTOR', id_recurso: s.tutorAna, desde: `${LUNES}T14:00`, hasta: '2027-03-02T12:00', motivo: 'Viaje' },
      s.ana,
    );
    expect([status, body.data.clases_afectadas]).toEqual([201, 1]);
    const deOtro = { id_recurso: s.tutorBeto, desde: `${LUNES}T14:00`, hasta: `${LUNES}T15:00`, motivo: 'Viaje' };
    expect((await post('tutor/bloqueos', deOtro, s.ana)).status).toBe(404);
    const encima = await post(
      'agenda/citas',
      s.cita({ fecha: '2027-03-02', hora_inicio: '11:00', hora_fin: '12:30' }),
      s.coordinacion,
    );
    expect(encima.body.error.choques[0]).toMatchObject({ tipo: 'BLOQUEO', hora_inicio: '00:00', hora_fin: '12:00' });
    await s.crear({ fecha: '2027-03-02', hora_inicio: '12:00', hora_fin: '13:00' });
    // La que ya estaba se puede corregir, no mover dentro del bloqueo.
    const editar = (version: number, cambios: Fila) =>
      s.e.llamar('patch', `agenda/citas/${cita.id_cita}`, { version, cambios }, { usuario: s.coordinacion });
    expect((await editar(1, { motivo: 'EXAMEN' })).status).toBe(200);
    expect((await editar(2, { hora_inicio: '17:00', hora_fin: '18:00' })).status).toBe(409);
    await expect(
      s.e.sql(
        `UPDATE servicios_educativos.cita SET inicio = '2027-03-01 17:00', fin = '2027-03-01 18:00' WHERE id_cita = $1`,
        [cita.id_cita],
      ),
    ).rejects.toThrow(/bloqueado/);
    expect((await quitar(`tutor/bloqueos/${body.data.bloqueo.id}`, s.beto)).status).toBe(404);
    expect((await quitar(`tutor/bloqueos/${body.data.bloqueo.id}`, s.ana)).status).toBe(204);
    expect((await editar(2, { hora_inicio: '17:00', hora_fin: '18:00' })).status).toBe(200);
  });

  it('el horario semanal de un curso avisa a quien lo dicta y a quien está inscrito', async () => {
    const [horario] = await s.e.sql(
      `INSERT INTO servicios_educativos.horarios (hora_inicio_lunes, hora_fin_lunes) VALUES ('16:00', '18:00') RETURNING id_horario`,
    );
    const curso = await crearCurso(s.e, horario.id_horario);
    await s.e.sql(
      `INSERT INTO servicios_educativos.inscripcion_curso (id_curso_version, id_estudiante) VALUES ($1, $2)`,
      [curso, s.alumnos[0]],
    );
    const vista = await s.e.ok('post', 'agenda/citas/revisar', s.cita(), { usuario: s.coordinacion });
    expect([vista.choques, vista.avisos]).toEqual([
      [],
      [{ fecha: LUNES, tipo: 'CURSO_PREVISTO', mensaje: 'Alumno Prueba tiene el curso Curso A de 16:00 a 18:00' }],
    ]);
  });

  it('configuración: materias sin repetir, motivos, reglas y solo el propio calendario para el tutor', async () => {
    const suya = await leer('tutor/configuracion', s.ana);
    expect(suya.tutores.map((t: Fila) => t.id)).toEqual([s.tutorAna]);
    expect(suya).toMatchObject({
      id_tutor_propio: s.tutorAna,
      tarifa_hora: '70.00',
      reglas: { minutos_antes_iniciar: 15, hora_cierre: '22:00' },
    });
    const todas = await leer('agenda/configuracion', s.coordinacion);
    expect(todas.tutores.length).toBeGreaterThanOrEqual(2);
    expect(todas.id_tutor_propio).toBeNull();
    const nombres = todas.materias.map((m: Fila) => m.nombre);
    expect(new Set(nombres).size).toBe(nombres.length);
    expect(todas.motivos_cancelacion.filter((m: Fila) => m.aplica_cargo)).toHaveLength(1);
  });

  it('una regla nueva rige desde su fecha', async () => {
    const regla = { vigente_desde: '2027-03-08', hora_cierre: '20:00' };
    expect((await post('servicios_educativos/agenda-regla', regla, s.coordinacion)).status).toBe(403);
    expect((await post('servicios_educativos/agenda-regla', regla, s.administracion)).status).toBe(201);
    const tarde = { hora_inicio: '19:30', hora_fin: '21:00' };
    await s.crear(tarde);
    const { body } = await post('agenda/citas', s.cita({ ...tarde, fecha: '2027-03-08' }), s.coordinacion);
    expect(body.error).toMatchObject({ code: 'FUERA_DE_HORARIO', field: 'hora_fin' });
  });

  it('busca estudiantes sin tildes, y el tutor solo entre los suyos', async () => {
    const [ajeno] = await s.e.sql(
      `INSERT INTO persona.persona (nombres, apellidos) VALUES ('Íñigo', 'Peñá') RETURNING id_persona`,
    );
    await s.e.sql(
      `INSERT INTO persona.persona_estudiante (id_persona, tipo, carrera, anio_ingreso) VALUES ($1, 'UNIVERSITARIO', 'Derecho', 2025)`,
      [ajeno.id_persona],
    );
    expect(await leer('agenda/estudiantes?search=INIGO%20pena', s.coordinacion)).toEqual([
      { id: ajeno.id_persona, nombre: 'Íñigo Peñá', saldo_paquete_minutos: 0 },
    ]);
    const suyos = (ruta: string) => leer(ruta, s.ana) as unknown as Promise<Fila[]>;
    expect(await suyos('tutor/estudiantes?search=inigo')).toEqual([]);
    const noEsSuyo = s.cita({ alumnos: [ajeno.id_persona], id_tutor: undefined });
    expect((await post('tutor/citas', noEsSuyo, s.ana)).body.error.code).toBe('REFERENCIA_INEXISTENTE');
    // Coordinación se lo agenda: desde entonces es suyo.
    await s.crear({ alumnos: [ajeno.id_persona] });
    expect((await suyos('tutor/estudiantes?search=inigo'))[0]).toMatchObject({
      id: String(ajeno.id_persona),
      saldo_paquete_minutos: 0,
    });
  });
});
