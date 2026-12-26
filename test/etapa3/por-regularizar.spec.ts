import { Fila } from '../etapa1/entorno';
import { clave, crearEscenario, Escenario, LUNES, pago } from './agenda';

jest.setTimeout(120000);

const MARTES = '2027-03-02';

describe('Clases en curso que nadie cerró', () => {
  let s: Escenario;
  beforeAll(async () => {
    s = await crearEscenario('por_regularizar');
    await s.e.sql(`UPDATE servicios_educativos.agenda_regla SET hora_apertura = '00:00', hora_cierre = '23:59'`);
  });
  afterAll(() => s?.e.cerrar());
  beforeEach(async () => {
    await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion CASCADE`);
    await s.e.sql(`DELETE FROM servicios_educativos.clase_por_hora`);
    await s.reloj(`${LUNES}T08:00:00`);
  });

  const como = (puerta: 'tutor' | 'agenda') => async (cita: Fila, ruta: string, cuerpo: Fila) => {
    const usuario = puerta === 'tutor' ? s.ana : s.coordinacion;
    const { status, body } = await s.e.llamar('post', `${puerta}/citas/${cita.id_cita}/${ruta}`, cuerpo, {
      usuario,
      clave: clave(),
    });
    return { status, codigo: body.error?.code, data: body.data };
  };
  const tutor = como('tutor');
  const coordinacion = como('agenda');
  const lista = async (puerta: 'tutor' | 'agenda', usuario: number) =>
    (await s.e.ok('get', `${puerta}/por-regularizar`, undefined, { usuario })) as Fila[];
  const ver = (cita: Fila, usuario = s.ana, puerta = 'tutor') =>
    s.e.ok('get', `${puerta}/citas/${cita.id_cita}`, undefined, { usuario });
  const iniciada = async (datos: Fila, momento: string) => {
    const cita = await s.crear(datos);
    await s.reloj(momento);
    expect((await tutor(cita, 'iniciar', { version: 1 })).status).toBe(200);
    return cita;
  };
  const alumnos = () => [pago(s.alumnos[0])];

  it('la olvidada ayer no impide iniciar la de hoy; dos de hoy, sí', async () => {
    const [hoy, despues] = [await s.crear({ fecha: MARTES }), await s.crear({ fecha: MARTES, hora_inicio: '16:30', hora_fin: '18:00' })]; // prettier-ignore
    const ayer = await iniciada({}, `${LUNES}T15:00:00`);
    expect((await ver(ayer)).por_regularizar).toBe(false);
    expect(await lista('tutor', s.ana)).toEqual([]);

    await s.reloj(`${MARTES}T15:00:00`);
    expect(await tutor(hoy, 'iniciar', { version: 1 })).toMatchObject({ status: 200 });
    await s.reloj(`${MARTES}T16:30:00`);
    expect((await tutor(despues, 'iniciar', { version: 1 })).codigo).toBe('OTRA_CLASE_EN_CURSO');
    expect((await lista('tutor', s.ana)).map(({ id_cita }) => id_cita)).toEqual([ayer.id_cita]);
  });

  it('la ven coordinación y su tutor; solo coordinación la cierra, con motivo, y queda atrasada', async () => {
    const cita = await iniciada({}, `${LUNES}T15:00:00`);
    await s.reloj(`${MARTES}T08:00:00`);
    const [suya] = await lista('tutor', s.ana);
    expect(suya).toMatchObject({ id_cita: cita.id_cita, estado: 'EN_CURSO', por_regularizar: true, acciones: [] });
    expect(await lista('tutor', s.beto)).toEqual([]);
    expect((await lista('agenda', s.coordinacion))[0].acciones).toContain('CERRAR');

    const cierre = { version: 2, alumnos: alumnos() };
    expect((await tutor(cita, 'cerrar', cierre)).codigo).toBe('FECHA_PASADA');
    const real = { ...cierre, hora_fin_real: `${LUNES}T16:20:00` };
    expect((await coordinacion(cita, 'cerrar', real)).status).toBe(400);
    const { data } = await coordinacion(cita, 'cerrar', { ...real, motivo_en_lugar: 'Se olvidó de cerrarla' });
    expect(data).toMatchObject({
      estado: 'POR_CONFIRMAR',
      por_regularizar: false,
      hora_fin_real: `${LUNES}T16:20:00`,
      atraso: { motivo: 'Se olvidó de cerrarla' },
    });
    expect(await lista('agenda', s.coordinacion)).toEqual([]);
  });

  it('la que empezó 23:30 y sigue a las 00:10 no está olvidada: la cierra su tutor, sin atraso', async () => {
    const siguiente = await s.crear({ fecha: MARTES, hora_inicio: '00:15', hora_fin: '01:00', id_aula: s.aula2 });
    const cita = await iniciada({ hora_inicio: '23:15', hora_fin: '23:45' }, `${LUNES}T23:30:00`);
    await s.reloj(`${MARTES}T00:10:00`);
    expect(await ver(cita)).toMatchObject({ por_regularizar: false, acciones: ['CERRAR'] });
    expect(await lista('agenda', s.coordinacion)).toEqual([]);
    expect((await tutor(siguiente, 'iniciar', { version: 1 })).codigo).toBe('OTRA_CLASE_EN_CURSO');

    const { data } = await tutor(cita, 'cerrar', { version: 2, alumnos: [pago(s.alumnos[0], { efectivo: '35.00' })] });
    expect(data).toMatchObject({ estado: 'POR_CONFIRMAR', hora_fin_real: `${MARTES}T00:10:00`, atraso: null });
    const [{ minutos }] = await s.e.sql(
      `SELECT minutos_real::float8 AS minutos FROM contabilidad.v_pendientes_pago_tutor WHERE id_tutor = $1`,
      [s.tutorAna],
    );
    expect(minutos).toBe(40);
    expect((await tutor(siguiente, 'iniciar', { version: 1 })).status).toBe(200);
  });

  it('deja de esperar cuando pasa lo máximo que dura una clase, según la regla vigente', async () => {
    const cita = await iniciada({ hora_inicio: '23:00', hora_fin: '23:45' }, `${LUNES}T23:00:00`);
    await s.reloj(`${MARTES}T04:00:00`);
    expect((await ver(cita)).por_regularizar).toBe(false);
    await s.reloj(`${MARTES}T04:00:01`);
    expect((await ver(cita)).por_regularizar).toBe(true);
    await s.e.sql(`UPDATE servicios_educativos.agenda_regla SET duracion_maxima_minutos = 360`);
    expect((await ver(cita)).por_regularizar).toBe(false);
    await s.e.sql(`UPDATE servicios_educativos.agenda_regla SET duracion_maxima_minutos = 300`);
  });

  it('si el tutor tocó terminar a tiempo y no llegó a enviar, todavía la envía él', async () => {
    const cita = await iniciada({}, `${LUNES}T15:00:00`);
    await s.reloj(`${LUNES}T16:30:00`);
    expect((await tutor(cita, 'cierre', {})).status).toBeLessThan(300);
    await s.reloj(`${MARTES}T08:00:00`);
    expect(await ver(cita)).toMatchObject({ por_regularizar: true, acciones: ['CERRAR'] });
    const { data } = await tutor(cita, 'cerrar', { version: 2, alumnos: alumnos() });
    expect(data).toMatchObject({ estado: 'POR_CONFIRMAR', hora_fin_real: `${LUNES}T16:30:00` });
  });

  it('una clase sin cita olvidada tampoco impide iniciar', async () => {
    const abrir = (momento: string) =>
      s.e.sql(
        `INSERT INTO servicios_educativos.clase_por_hora (id_aula, id_estudiante, id_tutor, id_materia_tree, motivo, hora_llegada, estado_operativo)
         VALUES ($1, $2, $3, $4, 'APOYO', $5, 'ABIERTA')`,
        [s.aula, s.alumnos[1], s.tutorAna, s.materia, momento],
      );
    const cita = await s.crear({ fecha: MARTES });
    await s.reloj(`${MARTES}T15:00:00`);
    await abrir(`${MARTES}T10:00:00`);
    await expect(abrir(`${MARTES}T11:00:00`)).rejects.toThrow(/ux_cph_tutor_abierta_dia/);
    expect((await tutor(cita, 'iniciar', { version: 1 })).codigo).toBe('OTRA_CLASE_EN_CURSO');
    await s.e.sql(`DELETE FROM servicios_educativos.clase_por_hora`);
    await abrir(`${LUNES}T10:00:00`);
    expect((await tutor(cita, 'iniciar', { version: 1 })).status).toBe(200);
  });

  it('el mes no se cierra mientras quede una por regularizar', async () => {
    const cita = await iniciada({}, `${LUNES}T15:00:00`);
    await s.reloj('2027-04-01T08:00:00');
    const [{ id_periodo }] = await s.e.sql(
      `INSERT INTO contabilidad.periodo_contable (codigo, anio, mes, fecha_inicio, fecha_fin, estado)
       VALUES ('2027-03', 2027, 3, '2027-03-01', '2027-03-31', 'ABIERTO') RETURNING id_periodo`,
    );
    // Una vez cerrada queda por confirmar: el mes se cierra dejando dicho por qué.
    const pendientes = { motivo_pendientes: 'Se confirma el lunes' };
    const cerrarMes = () =>
      s.e.llamar('post', `contabilidad/reportes/periodos/${id_periodo}/cerrar`, pendientes, { usuario: s.contador });
    expect((await cerrarMes()).status).toBe(409);
    const cierre = { version: 2, alumnos: alumnos(), hora_fin_real: `${LUNES}T16:30:00`, motivo_en_lugar: 'Olvidada' };
    expect((await coordinacion(cita, 'cerrar', cierre)).status).toBe(200);
    expect((await cerrarMes()).status).toBeLessThan(300);
  });
});
