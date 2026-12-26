import { Fila } from '../etapa1/entorno';
import { clave, crearCurso, crearEscenario, Escenario, LUNES, pago } from './agenda';

jest.setTimeout(120000);

/** La misma clase anotada por dos caminos: el calendario, el parte y la ruta antigua de clases por hora. */
describe('Una clase se registra y se cobra una sola vez', () => {
  let s: Escenario;
  beforeAll(async () => {
    s = await crearEscenario('doble_registro');
  });
  afterAll(() => s?.e.cerrar());
  beforeEach(async () => {
    await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion CASCADE`);
    await s.e.sql(`DELETE FROM servicios_educativos.clase_por_hora c WHERE NOT EXISTS (
      SELECT 1 FROM contabilidad.transaccion_venta v WHERE v.id_clase_por_hora = c.id_clase)`);
    await s.reloj(`${LUNES}T08:00:00`);
  });

  const lugar = { motivo_en_lugar: 'El tutor no tiene señal' };
  const comoCoord = (ruta: string, cuerpo: unknown) =>
    s.e.llamar('post', `agenda/citas/${ruta}`, cuerpo, { usuario: s.coordinacion, clave: clave() });
  /** Una fila del parte. Sin `id_clase_por_hora` crea la clase. */
  const parte = (datos: Fila = {}) =>
    s.e.llamar(
      'post',
      'contabilidad/venta-clase/registrar',
      {
        fecha_transaccion: LUNES,
        id_estudiante: s.alumnos[0],
        id_tutor: s.tutorAna,
        id_aula: s.aula,
        id_materia_tree: s.materia,
        motivo_clase: 'APOYO',
        hora_ingreso: '15:00',
        hora_salida: '16:30',
        monto_efectivo: 105,
        ...datos,
      },
      { usuario: s.contador },
    );
  const porHora = (datos: Fila = {}) =>
    s.e.llamar(
      'post',
      'servicios_educativos/clase-por-hora',
      {
        ...{ id_aula: s.aula, id_estudiante: s.alumnos[0], id_tutor: s.tutorAna, id_materia_tree: s.materia },
        ...{ motivo: 'APOYO', hora_llegada: `${LUNES}T15:00:00`, hora_salida: `${LUNES}T16:30:00` },
        estado_operativo: 'CERRADA',
        ...datos,
      },
      { usuario: s.coordinacion },
    );
  const dictada = async (datos: Fila = {}) => {
    const cita = await s.crear(datos);
    await s.reloj(`${LUNES}T15:00:00`);
    await comoCoord(`${cita.id_cita}/iniciar`, { version: 1, ...lugar });
    await s.reloj(`${LUNES}T16:30:00`);
    const alumnos = cita.alumnos.map(({ id }: Fila) => pago(id));
    const cerrada = await comoCoord(`${cita.id_cita}/cerrar`, { version: 2, alumnos, ...lugar });
    expect(cerrada.status).toBe(200);
    const [{ id_clase }] = await s.e.sql(`SELECT id_clase FROM servicios_educativos.cita WHERE id_cita = $1`, [
      cita.id_cita,
    ]);
    return { cita, id_clase };
  };
  const pendientes = async () =>
    Number(
      (
        await s.e.sql(`SELECT COUNT(*) AS n FROM contabilidad.v_pendientes_pago_tutor WHERE id_tutor = $1`, [
          s.tutorAna,
        ])
      )[0].n,
    );

  it('el parte no cobra la clase de una cita: su cobro nace al cerrarla', async () => {
    const { id_clase } = await dictada();
    const { status, body } = await parte({ id_clase_por_hora: id_clase });
    expect([status, body.error?.code]).toEqual([409, 'CLASE_DE_LA_AGENDA']);
  });

  it.each([
    ['ya dictada', true],
    ['todavía programada', false],
  ])('ni el parte ni la ruta antigua la anotan otra vez: %s', async (_, yaDictada) => {
    if (yaDictada) await dictada();
    else await s.crear();
    await s.reloj(`${LUNES}T18:00:00`);
    const antes = await pendientes();
    for (const intento of [parte, porHora]) {
      const { status, body } = await intento();
      expect([status, body.error?.code]).toEqual([409, 'CLASE_DE_LA_AGENDA']);
    }
    expect(await pendientes()).toBe(antes);
  });

  it('el tutor, el aula y el alumno de una cita no están en otra clase por hora; los demás sí', async () => {
    await s.crear();
    const otros = { id_tutor: s.tutorBeto, id_aula: s.aula2, id_estudiante: s.alumnos[1] };
    for (const recurso of ['id_tutor', 'id_aula', 'id_estudiante'] as const) {
      const { [recurso]: _, ...resto } = otros;
      expect((await porHora(resto)).status).toBe(409);
    }
    expect((await porHora(otros)).status).toBe(201);
    // Se tocan en el borde, o es en línea y no usa el aula.
    expect((await porHora({ hora_llegada: `${LUNES}T16:30:00`, hora_salida: `${LUNES}T17:30:00` })).status).toBe(201);
    const enLinea = { ...otros, id_aula: s.aula, modalidad: 'VIRTUAL', id_estudiante: s.alumnos[2] };
    expect((await porHora({ ...enLinea, id_tutor: s.tutorBeto, hora_salida: `${LUNES}T15:30:00` })).status).toBe(201);
  });

  it('al revés: no se agenda ni se registra encima de lo que ya anotó el parte', async () => {
    await s.reloj('2027-03-02T09:00:00');
    expect((await parte({ id_estudiante: s.alumnos[2], hora_ingreso: '10:00', hora_salida: '11:00' })).status).toBe(
      201,
    );
    const pasada = s.cita({ hora_inicio: '10:30', hora_fin: '11:30', motivo_atraso: 'Se olvidó' });
    const { status, body } = await s.e.llamar('post', 'agenda/citas', pasada, { usuario: s.coordinacion });
    expect([status, body.error?.code, body.error?.choques?.[0].tipo]).toEqual([409, 'CHOQUE_DE_AGENDA', 'TUTOR']);
    // Las horas reales tampoco: el tutor cobraría dos veces los mismos minutos.
    const cita = await s.crear({ hora_inicio: '11:00', hora_fin: '12:00', motivo_atraso: 'Se olvidó' });
    const registrar = (desde: string) =>
      comoCoord(`${cita.id_cita}/registrar-dictada`, {
        ...{ version: 1, alumnos: [pago(s.alumnos[0], { efectivo: '70.00' })], ...lugar },
        ...{ hora_inicio_real: `${LUNES}T${desde}`, hora_fin_real: `${LUNES}T12:00` },
      });
    expect((await registrar('10:15')).status).toBe(409);
    expect((await registrar('11:00')).status).toBe(200);
  });

  it('una clase abierta por la ruta antigua se puede cerrar aunque se haya alargado', async () => {
    const abierta = await porHora({
      hora_llegada: `${LUNES}T14:00:00`,
      hora_salida: null,
      estado_operativo: 'ABIERTA',
    });
    expect(abierta.status).toBe(201);
    await s.crear();
    const cerrar = await s.e.llamar(
      'patch',
      `servicios_educativos/clase-por-hora/${abierta.body.data.id_clase}`,
      { estado_operativo: 'CERRADA', hora_salida: `${LUNES}T15:05:00` },
      { usuario: s.coordinacion },
    );
    expect(cerrar.status).toBe(200);
  });

  it('parte y cita a la vez: queda una', async () => {
    for (let i = 0; i < 6; i += 1) {
      await s.reloj('2027-03-02T09:00:00');
      const horas = { ini: `${10 + i}:00`, fin: `${11 + i}:00` };
      const fecha = '2027-02-22';
      const respuestas = await Promise.all([
        parte({ fecha_transaccion: fecha, hora_ingreso: horas.ini, hora_salida: horas.fin }),
        s.e.llamar(
          'post',
          'agenda/citas',
          s.cita({ fecha, hora_inicio: horas.ini, hora_fin: horas.fin, motivo_atraso: 'Se olvidó' }),
          { usuario: s.coordinacion },
        ),
      ]);
      expect(respuestas.map(({ status }) => status).sort()).toEqual([201, 409]);
    }
  });

  it('una clase cobrada no cambia de hora, tutor ni alumno hasta anular su venta', async () => {
    await s.reloj('2027-03-02T09:00:00');
    const fila = { id_estudiante: s.alumnos[1], hora_ingreso: '08:00', hora_salida: '09:00' };
    const venta = await parte(fila);
    expect(venta.status).toBe(201);
    const [clase] = await s.e.sql(
      `SELECT id_clase, id_transaccion FROM servicios_educativos.clase_por_hora
         JOIN contabilidad.transaccion_venta ON id_clase_por_hora = id_clase WHERE hora_llegada = $1`,
      [`${LUNES}T08:00:00`],
    );
    const editar = async (datos: Fila) => {
      const ruta = `servicios_educativos/clase-por-hora/${clase.id_clase}`;
      const { status, body } = await s.e.llamar('patch', ruta, datos, { usuario: s.coordinacion });
      return [status, body.error?.code];
    };
    const mover = { hora_llegada: `${LUNES}T10:00:00`, hora_salida: `${LUNES}T11:00:00` };
    for (const datos of [
      mover,
      { hora_salida: `${LUNES}T09:30:00` },
      { id_tutor: s.tutorBeto },
      { id_estudiante: s.alumnos[2] },
    ]) {
      expect(await editar(datos)).toEqual([409, 'CLASE_YA_COBRADA']);
    }
    // El mismo parte otra vez no cobra dos veces, y lo que no identifica a la clase sí se corrige.
    expect((await parte(fila)).status).toBe(409);
    expect(await editar({ motivo: 'EXAMEN' })).toEqual([200, undefined]);
    const anular = await s.e.llamar(
      'post',
      `contabilidad/venta/${clase.id_transaccion}/anular`,
      { motivo: 'Se anotó a otra hora', anular_clase: false },
      { usuario: s.contador },
    );
    expect([200, 201]).toContain(anular.status);
    expect(await editar({ ...mover, atraso_motivo: 'Se anotó a otra hora' })).toEqual([200, undefined]);
  });

  it('una cita también exige un aula, por la base', async () => {
    const [sala] = await s.e.sql(
      `INSERT INTO infraestructura.espacio (id_edificio, tipo, categoria_sala, nombre)
       SELECT id_edificio, 'SALA', 'OFICINA', 'Oficina' FROM infraestructura.espacio WHERE id_espacio = $1 RETURNING id_espacio`,
      [s.aula],
    );
    const cita = await s.crear();
    await expect(
      s.e.sql(`UPDATE servicios_educativos.cita SET id_aula = $1 WHERE id_cita = $2`, [sala.id_espacio, cita.id_cita]),
    ).rejects.toThrow(/no es un aula/);
  });

  it('un alumno inscrito en un curso no se agenda a la hora de una clase del curso', async () => {
    const curso = await crearCurso(s.e);
    await s.e.sql(
      `INSERT INTO servicios_educativos.inscripcion_curso (id_curso_version, id_estudiante) VALUES ($1, $2)`,
      [curso, s.alumnos[0]],
    );
    const [{ id_clase_curso }] = await s.e.sql(
      `INSERT INTO servicios_educativos.clase_curso (id_curso_version, fecha, hora_inicio_real, hora_fin_real)
       VALUES ($1, $2, '16:00', '18:00') RETURNING id_clase_curso`,
      [curso, LUNES],
    );
    const { status, body } = await s.e.llamar('post', 'agenda/citas', s.cita(), { usuario: s.coordinacion });
    expect([status, body.error?.choques?.map((c: Fila) => c.tipo)]).toEqual([409, ['ALUMNO']]);
    await s.crear({ alumnos: [s.alumnos[1]] });
    await s.e.sql(`UPDATE servicios_educativos.clase_curso SET estado = 'Cancelada' WHERE id_clase_curso = $1`, [
      id_clase_curso,
    ]);
    await s.crear({ id_tutor: s.tutorBeto, id_aula: s.aula2 });
    await s.e.sql(`DELETE FROM servicios_educativos.clase_curso`);
    await s.e.sql(`DELETE FROM servicios_educativos.inscripcion_curso`);
  });
});
