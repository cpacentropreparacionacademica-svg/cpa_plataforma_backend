import { Fila } from '../etapa1/entorno';
import { clave, crearEscenario, Escenario, LUNES, ocupacionDe } from './agenda';

describe('Agendar, cambiar, cancelar y deshacer', () => {
  let s: Escenario;
  beforeAll(async () => {
    s = await crearEscenario('citas');
  });
  afterAll(() => s?.e.cerrar());
  beforeEach(async () => {
    // Cada prueba empieza con la agenda vacía.
    await s.reloj(`${LUNES}T08:00:00`);
    await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion CASCADE`);
  });

  const coord = () => ({ usuario: s.coordinacion });
  const tutor = () => ({ usuario: s.ana });
  const agenda = (metodo: 'get' | 'post' | 'patch', ruta: string, cuerpo?: unknown, opciones = coord()) =>
    s.e.llamar(metodo, `agenda/${ruta}`, cuerpo, opciones);

  it('crea una cita con varios alumnos, cada uno con su precio, sin número todavía', async () => {
    await s.e.sql(
      `INSERT INTO servicios_educativos.tarifa_clase (id_estudiante, precio_hora, vigente_desde) VALUES ($1, 60, '2020-01-01')`,
      [s.alumnos[1]],
    );
    const cita = await s.crear({ alumnos: [s.alumnos[0], s.alumnos[1]] });
    expect(cita).toMatchObject({
      estado: 'PROGRAMADA',
      version: 1,
      fecha: LUNES,
      hora_inicio: '15:00',
      hora_fin: '16:30',
      numero_clase: null,
      serie: null,
      declaracion: null,
      precio_alumno: '105.00',
    });
    expect(cita.alumnos.map((a: { precio: string; precio_si_falta: string }) => [a.precio, a.precio_si_falta])).toEqual(
      [
        ['105.00', '52.50'],
        ['90.00', '45.00'],
      ],
    );
    expect(cita.acciones).toEqual(['EDITAR', 'REPROGRAMAR', 'CANCELAR', 'INICIAR', 'NADIE_VINO']);
    expect(await ocupacionDe(s.e, cita.id_cita)).toBe(4);
  });

  it('el precio queda congelado aunque cambie la tarifa', async () => {
    const cita = await s.crear();
    await s.e.sql(
      `INSERT INTO servicios_educativos.tarifa_clase (precio_hora, vigente_desde) VALUES (100, '2027-03-02')`,
    );
    const igual = await agenda('patch', `citas/${cita.id_cita}`, { version: 1, cambios: { motivo: 'EXAMEN' } });
    expect(igual.body.data.citas[0]).toMatchObject({ precio_alumno: '105.00', motivo: 'EXAMEN', version: 2 });
    // Pasada al martes, cuesta lo que cuesta el martes.
    const movida = await agenda('patch', `citas/${cita.id_cita}`, { version: 2, cambios: { fecha: '2027-03-02' } });
    expect(movida.body.data.citas[0].precio_alumno).toBe('150.00');
    await s.e.sql(`DELETE FROM servicios_educativos.tarifa_clase WHERE precio_hora = 100`);
  });

  it.each([
    ['tutor', { id_aula: 'aula2', alumnos: [1] }, 'TUTOR'],
    ['aula', { id_tutor: 'tutorBeto', alumnos: [1] }, 'AULA'],
    ['alumno', { id_tutor: 'tutorBeto', id_aula: 'aula2', alumnos: [0] }, 'ALUMNO'],
  ])('un choque de %s impide guardar y propone una salida', async (_, cambio, tipo) => {
    await s.crear();
    const datos: Record<string, unknown> = { hora_inicio: '16:15', hora_fin: '17:15' };
    for (const [campo, valor] of Object.entries(cambio)) {
      datos[campo] = Array.isArray(valor) ? valor.map((i) => s.alumnos[i]) : s[valor as 'aula2'];
    }
    const { status, body } = await agenda('post', 'citas', s.cita(datos));
    expect([status, body.error.code]).toEqual([409, 'CHOQUE_DE_AGENDA']);
    expect(body.error.choques.map((c: { tipo: string }) => c.tipo)).toEqual([tipo]);
    expect(body.error.choques[0].mensaje).toContain('de 15:00 a 16:30');
    expect(body.error.alternativas).toEqual({ id_aula: tipo === 'AULA' ? s.aula2 : null, hora_inicio: '16:30' });
  });

  it('tocarse en el borde no es choque', async () => {
    await s.crear();
    await s.crear({ hora_inicio: '16:30', hora_fin: '17:30' });
    await s.crear({ hora_inicio: '14:00', hora_fin: '15:00' });
  });

  it('una cancelada libera su lugar', async () => {
    const cita = await s.crear();
    await s.e.ok('post', `agenda/citas/${cita.id_cita}/cancelar`, { version: 1, motivo: 'ERROR_AGENDA' }, coord());
    expect(await ocupacionDe(s.e, cita.id_cita)).toBe(0);
    await s.crear();
  });

  it('el choque se impide también si alguien escribe directo en la base', async () => {
    const cita = await s.crear();
    const otra = await s.crear({ hora_inicio: '18:00', hora_fin: '19:00' });
    await expect(
      s.e.sql(
        `UPDATE servicios_educativos.cita SET inicio = '2027-03-01 16:00', fin = '2027-03-01 17:00' WHERE id_cita = $1`,
        [otra.id_cita],
      ),
    ).rejects.toThrow(/ex_agenda_ocupacion/);
    await expect(
      s.e.sql(`UPDATE servicios_educativos.cita SET estado = 'CONFIRMADA' WHERE id_cita = $1`, [cita.id_cita]),
    ).rejects.toThrow(/no puede pasar a confirmada/);
    await expect(s.e.sql(`DELETE FROM servicios_educativos.cita WHERE id_cita = $1`, [cita.id_cita])).rejects.toThrow(
      /no se borran/,
    );
  });

  it('las clases de curso ocupan a su tutor y su aula, en los dos sentidos', async () => {
    const [version] = await s.e.sql(`SELECT id_curso_version FROM servicios_educativos.curso_version LIMIT 1`);
    const curso = version ?? (await crearVersion());
    const insertar = (hora: string, fin: string) =>
      s.e.sql(
        `INSERT INTO servicios_educativos.clase_curso (id_curso_version, id_aula, id_tutor, fecha, hora_inicio_real, hora_fin_real)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id_clase_curso`,
        [curso.id_curso_version, s.aula2, s.tutorAna, LUNES, hora, fin],
      );
    await insertar('10:00', '12:00');
    const { status, body } = await agenda('post', 'citas', s.cita({ hora_inicio: '11:00', hora_fin: '12:30' }));
    expect([status, body.error.choques[0].tipo]).toEqual([409, 'TUTOR']);
    await s.crear({ hora_inicio: '12:00', hora_fin: '13:00' });
    await expect(insertar('12:30', '14:00')).rejects.toThrow(/ex_agenda_ocupacion/);
    await s.e.sql(`DELETE FROM servicios_educativos.clase_curso`);
  });

  async function crearVersion() {
    const [producto] = await s.e.sql(
      `INSERT INTO servicios_educativos.producto_educativo (nombre) VALUES ('Curso de prueba') RETURNING *`,
    );
    const [fila] = await s.e.sql(
      `INSERT INTO servicios_educativos.curso_version (id_curso, nombre_version) VALUES ($1, 'Curso A') RETURNING id_curso_version`,
      [Object.values(producto)[0]],
    );
    return fila;
  }

  it('una versión vieja responde 409 con la cita vigente', async () => {
    const cita = await s.crear();
    await s.e.ok('patch', `agenda/citas/${cita.id_cita}`, { version: 1, cambios: { hora_fin: '17:00' } }, coord());
    const { status, body } = await s.e.llamar(
      'patch',
      `tutor/citas/${cita.id_cita}`,
      { version: 1, cambios: { hora_fin: '16:00' } },
      tutor(),
    );
    expect([status, body.error.code]).toEqual([409, 'VERSION_DESACTUALIZADA']);
    expect(body.error.actual).toMatchObject({ version: 2, hora_fin: '17:00', precio_alumno: '140.00' });
  });

  it('quitar y volver a poner un alumno no duplica nada', async () => {
    const cita = await s.crear({ alumnos: [s.alumnos[0], s.alumnos[1]] });
    const cambiar = async (version: number, alumnos: string[]) =>
      (await s.e.ok('patch', `agenda/citas/${cita.id_cita}`, { version, cambios: { alumnos } }, coord())).citas[0];
    expect((await cambiar(1, [s.alumnos[1]])).alumnos).toHaveLength(1);
    expect(await ocupacionDe(s.e, cita.id_cita)).toBe(3);
    expect((await cambiar(2, [s.alumnos[0], s.alumnos[1]])).alumnos).toHaveLength(2);
    expect(await ocupacionDe(s.e, cita.id_cita)).toBe(4);
  });

  it('cancelar con menos de 24 horas y motivo que cobra deja el 50 % al alumno y al tutor', async () => {
    const tarde = await s.crear({ hora_inicio: '15:00' });
    const aTiempo = await s.crear({ fecha: '2027-03-02', hora_inicio: '08:00', hora_fin: '09:00' });
    const cancelar = async (cita: Fila, motivo: string) =>
      (await s.e.ok('post', `agenda/citas/${cita.id_cita}/cancelar`, { version: 1, motivo }, coord())).citas[0];
    const cobrada = await cancelar(tarde, 'AVISO_ALUMNO');
    expect(cobrada).toMatchObject({
      estado: 'CANCELADA',
      cancelacion: { motivo: 'AVISO_ALUMNO', fuera_de_plazo: true },
      // 45 por hora × 1,5 h × 50 %.
      pago_tutor_cargo: '33.75',
      acciones: [],
    });
    expect(cobrada.alumnos[0].cargo).toBe('52.50');
    // Exactamente 24 horas antes todavía es a tiempo.
    expect(await cancelar(aTiempo, 'AVISO_ALUMNO')).toMatchObject({
      cancelacion: { fuera_de_plazo: false },
      pago_tutor_cargo: null,
    });
    expect(await cancelar(await s.crear(), 'NO_PUEDE_TUTOR')).toMatchObject({ cancelacion: { fuera_de_plazo: false } });
  });

  it('deshace crear, mover y cancelar; y se niega si alguien cambió algo después', async () => {
    const alta = await s.e.ok('post', 'agenda/citas', s.cita(), coord());
    const deshacer = (id: string, opciones = coord()) =>
      agenda('post', `operaciones/${id}/deshacer`, undefined, opciones);
    const [cita] = alta.citas;
    const movida = await s.e.ok(
      'patch',
      `agenda/citas/${cita.id_cita}`,
      { version: 1, cambios: { fecha: '2027-03-03', hora_inicio: '10:00', hora_fin: '11:00' } },
      coord(),
    );
    expect((await deshacer(alta.operacion.id)).body.error.code).toBe('NO_SE_PUEDE_DESHACER');
    expect((await deshacer(movida.operacion.id, { usuario: s.administracion })).status).toBe(404);

    const vuelta = await deshacer(movida.operacion.id);
    expect(vuelta.body.data.citas[0]).toMatchObject({
      fecha: LUNES,
      hora_inicio: '15:00',
      precio_alumno: '105.00',
      version: 3,
    });
    expect((await deshacer(movida.operacion.id)).body.error.code).toBe('NO_SE_PUEDE_DESHACER');

    const cancelada = await s.e.ok(
      'post',
      `agenda/citas/${cita.id_cita}/cancelar`,
      { version: 3, motivo: 'AVISO_ALUMNO' },
      coord(),
    );
    const viva = (await deshacer(cancelada.operacion.id)).body.data.citas[0];
    expect(viva).toMatchObject({ estado: 'PROGRAMADA', cancelacion: null, pago_tutor_cargo: null });
    expect(viva.alumnos[0].cargo).toBeNull();
    expect(await ocupacionDe(s.e, cita.id_cita)).toBe(3);

    const tipos = (await s.e.ok(
      'get',
      `agenda/citas/${cita.id_cita}/historial`,
      undefined,
      coord(),
    )) as unknown as Array<{
      tipo: string;
    }>;
    expect(tipos.map(({ tipo }) => tipo)).toEqual(['CREADA', 'EDITADA', 'EDITADA', 'CANCELADA', 'DESHECHA']);
  });

  it('no deshace una cancelación si el lugar ya se ocupó ni pasado el plazo', async () => {
    const cita = await s.crear();
    const cancelada = await s.e.ok(
      'post',
      `agenda/citas/${cita.id_cita}/cancelar`,
      { version: 1, motivo: 'ERROR_AGENDA' },
      coord(),
    );
    const nueva = await s.e.ok('post', 'agenda/citas', s.cita(), coord());
    const ocupada = await agenda('post', `operaciones/${cancelada.operacion.id}/deshacer`);
    expect([ocupada.status, ocupada.body.error.code]).toEqual([409, 'NO_SE_PUEDE_DESHACER']);
    expect(ocupada.body.error.choques.length).toBeGreaterThan(0);
    await s.reloj(`${LUNES}T08:10:01`);
    expect((await agenda('post', `operaciones/${nueva.operacion.id}/deshacer`)).body.error.code).toBe(
      'NO_SE_PUEDE_DESHACER',
    );
    await s.reloj(`${LUNES}T08:10:00`);
    const deshecha = await agenda('post', `operaciones/${nueva.operacion.id}/deshacer`);
    expect(deshecha.body.data).toMatchObject({ citas: [], retiradas: [nueva.citas[0].id_cita] });
    await s.crear();
  });

  it('reprogramar deja constancia en la original y crea otra ligada', async () => {
    const cita = await s.crear();
    const { citas, operacion } = await s.e.ok(
      'post',
      `agenda/citas/${cita.id_cita}/reprogramar`,
      { version: 1, motivo: 'El alumno viaja', fecha: '2027-03-04', hora_inicio: '09:00', hora_fin: '10:00' },
      coord(),
    );
    expect(citas).toHaveLength(2);
    expect(citas[0]).toMatchObject({ estado: 'REPROGRAMADA', reprogramacion: { id_cita_nueva: citas[1].id_cita } });
    expect(citas[1]).toMatchObject({
      estado: 'PROGRAMADA',
      fecha: '2027-03-04',
      reprogramacion: { id_cita_anterior: cita.id_cita },
    });
    const atras = await agenda('post', `operaciones/${operacion.id}/deshacer`);
    expect(atras.body.data).toMatchObject({
      citas: [{ estado: 'PROGRAMADA', fecha: LUNES }],
      retiradas: [citas[1].id_cita],
    });
  });

  it('el mismo envío dos veces crea una sola cita', async () => {
    const opciones = { ...coord(), clave: clave() };
    const [una, dos] = await Promise.all([
      s.e.llamar('post', 'agenda/citas', s.cita(), opciones),
      s.e.llamar('post', 'agenda/citas', s.cita(), opciones),
    ]);
    expect([una.status, dos.status]).toEqual([201, 201]);
    expect(una.body.data).toEqual(dos.body.data);
    expect(Number((await s.e.sql(`SELECT COUNT(*) AS n FROM servicios_educativos.cita`))[0].n)).toBe(1);
  });

  it.each([
    [{ hora_inicio: '06:45', hora_fin: '08:00' }, 'FUERA_DE_HORARIO', 'hora_inicio'],
    [{ hora_inicio: '21:00', hora_fin: '22:15' }, 'FUERA_DE_HORARIO', 'hora_fin'],
    [{ hora_fin: '15:15' }, 'FUERA_DE_HORARIO', 'hora_fin'],
    [{ hora_fin: '16:20' }, 'FUERA_DE_HORARIO', 'hora_fin'],
    [{ fecha: '2027-02-30' }, 'FECHA_INVALIDA', 'fecha'],
    [{ fecha: '2062-03-01' }, 'FECHA_INVALIDA', 'fecha'],
    [{ alumnos: [] }, 'DATO_INVALIDO', 'alumnos'],
    [{ alumnos: ['999999'] }, 'REFERENCIA_INEXISTENTE', 'alumnos'],
    [{ id_aula: '999999' }, 'REFERENCIA_INEXISTENTE', 'id_aula'],
    [{ id_materia: undefined }, 'DATO_OBLIGATORIO', 'id_materia'],
    [{ motivo: 'NO SE' }, 'OPCION_NO_VALIDA', 'motivo'],
    [{ sorpresa: 1 }, 'PARAMETRO_INVALIDO', 'sorpresa'],
    [{ repeticion: { dias: [9], hasta: '2027-04-01' } }, 'DATO_INVALIDO', 'dias'],
    [{ repeticion: { dias: [1, 2, 3, 4, 5], hasta: '2027-12-31' } }, 'SERIE_MUY_LARGA', 'hasta'],
  ])('rechaza %j con %s', async (datos, code, field) => {
    const { status, body } = await agenda('post', 'citas', s.cita(datos));
    expect([400, 422]).toContain(status);
    expect(body.error).toMatchObject({ code, field });
  });

  it('sin tarifa vigente no se agenda: el precio no se inventa', async () => {
    await s.e.sql(`UPDATE servicios_educativos.tarifa_clase SET vigente_desde = '2028-01-01' WHERE precio_hora = 70`);
    const { status, body } = await agenda('post', 'citas', s.cita({ alumnos: [s.alumnos[2]] }));
    expect([status, body.error.code]).toEqual([422, 'TARIFA_NO_CONFIGURADA']);
    const vista = await s.e.ok('post', 'agenda/citas/revisar', s.cita({ alumnos: [s.alumnos[2]] }), coord());
    expect([vista.precio_alumno, vista.avisos[0].tipo]).toEqual([null, 'SIN_TARIFA']);
    await s.e.sql(`UPDATE servicios_educativos.tarifa_clase SET vigente_desde = '2020-01-01' WHERE precio_hora = 70`);
  });
});
