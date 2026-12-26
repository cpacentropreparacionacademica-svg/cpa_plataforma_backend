import { Fila } from '../etapa1/entorno';
import { crearEscenario, Escenario, LUNES } from './agenda';

jest.setTimeout(120000);

describe('Series', () => {
  let s: Escenario;
  beforeAll(async () => {
    s = await crearEscenario('series');
  });
  afterAll(() => s?.e.cerrar());
  beforeEach(async () => {
    await s.reloj(`${LUNES}T08:00:00`);
    await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion CASCADE`);
    await s.e.sql(`DELETE FROM servicios_educativos.clase_por_hora`);
  });

  const coord = () => ({ usuario: s.coordinacion });
  const fechas = (citas: Fila[]) => citas.map((cita) => cita.fecha.slice(5));
  /** Lunes y miércoles, tres semanas: 1, 3, 8, 10, 15 y 17 de marzo. */
  const serie = async (datos: Fila = {}): Promise<Fila[]> =>
    (
      await s.e.ok(
        'post',
        'agenda/citas',
        s.cita({ repeticion: { dias: [1, 3], hasta: '2027-03-17' }, ...datos }),
        coord(),
      )
    ).citas;
  const cambiar = (cita: Fila, alcance: string, cambios: Fila) =>
    s.e.llamar('patch', `agenda/citas/${cita.id_cita}`, { version: cita.version, alcance, cambios }, coord());
  const todas = async (): Promise<Fila[]> =>
    (await s.e.ok('get', 'agenda/agenda?desde=2027-02-22&hasta=2027-04-20', undefined, coord())).citas;

  const todasDe = async (desde: string, hasta: string): Promise<Fila[]> =>
    (await s.e.ok('get', `agenda/agenda?desde=${desde}&hasta=${hasta}`, undefined, coord())).citas;

  it('crea los días elegidos hasta la fecha límite, salta las excepciones y cuenta las que faltan', async () => {
    const citas = await serie({ repeticion: { dias: [3], hasta: '2027-03-17', excepto: ['2027-03-10'] } });
    // El lunes en que empieza cuenta aunque no esté entre los días.
    expect(fechas(citas)).toEqual(['03-01', '03-03', '03-17']);
    expect(citas[1].serie).toMatchObject({
      dias: [1, 3],
      hasta: '2027-03-17',
      programadas_desde_esta: 2,
      programadas_total: 3,
    });
  });

  it('una sola fecha ocupada y no se guarda ninguna', async () => {
    await s.crear({ fecha: '2027-03-10', id_tutor: s.tutorBeto, alumnos: [s.alumnos[1]] });
    const { status, body } = await s.e.llamar(
      'post',
      'agenda/citas',
      s.cita({ repeticion: { dias: [1, 3], hasta: '2027-03-17' } }),
      coord(),
    );
    expect(status).toBe(409);
    expect(body.error.choques).toMatchObject([{ fecha: '2027-03-10', tipo: 'AULA' }]);
    expect(body.error.alternativas).toEqual({ id_aula: s.aula2, hora_inicio: '16:30' });
    expect(await todas()).toHaveLength(1);
  });

  it('cambia solo esta y sigue en su serie', async () => {
    const citas = await serie();
    const { body } = await cambiar(citas[2], 'ESTA', { hora_inicio: '09:00', hora_fin: '10:30' });
    expect(body.data.citas).toHaveLength(6);
    const vistas = await todas();
    expect(vistas.map((c) => c.hora_inicio)).toEqual(['15:00', '15:00', '09:00', '15:00', '15:00', '15:00']);
    expect(new Set(vistas.map((c) => c.serie.id_serie)).size).toBe(1);
  });

  it('cambia esta y las siguientes: la serie se parte y las anteriores no se tocan', async () => {
    const citas = await serie();
    const { body, status } = await cambiar(citas[2], 'SIGUIENTES', { fecha: '2027-03-09', id_aula: s.aula2 });
    expect(status).toBe(200);
    expect(fechas(body.data.citas)).toEqual(['03-01', '03-03', '03-09', '03-11', '03-16', '03-18']);
    const [a, , b] = body.data.citas;
    expect(a).toMatchObject({ version: 1, serie: { dias: [1, 3], hasta: '2027-03-03', programadas_total: 2 } });
    expect(b).toMatchObject({ version: 2, serie: { dias: [2, 4], hasta: '2027-03-18', programadas_total: 4 } });

    const atras = await s.e.ok('post', `agenda/operaciones/${body.data.operacion.id}/deshacer`, undefined, coord());
    expect(fechas(atras.citas)).toEqual(['03-01', '03-03', '03-08', '03-10', '03-15', '03-17']);
    expect(atras.citas[5].serie).toMatchObject({ hasta: '2027-03-17', dias: [1, 3], programadas_total: 6 });
  });

  it('correr toda la serie sobre sus propios lugares no choca consigo misma', async () => {
    const citas = await serie({ repeticion: { dias: [1, 2, 3, 4, 5], hasta: '2027-03-12' } });
    const { status, body } = await cambiar(citas[0], 'TODAS', { fecha: '2027-03-02' });
    expect(status).toBe(200);
    expect(fechas(body.data.citas)).toEqual([
      ...['03-02', '03-03', '03-04', '03-05', '03-06'],
      ...['03-09', '03-10', '03-11', '03-12', '03-13'],
    ]);
  });

  it('todas las que faltan: no toca lo dictado, lo iniciado ni lo que ya pasó', async () => {
    const citas = await serie();
    await s.reloj(`${LUNES}T15:00:00`);
    await s.e.ok(
      'post',
      `tutor/citas/${citas[0].id_cita}/iniciar`,
      { version: 1 },
      { usuario: s.ana, clave: 'iniciar-de-serie' },
    );
    // El miércoles 3 nadie la inició: quedó atrás.
    await s.reloj('2027-03-04T08:00:00');
    const { body } = await cambiar(citas[3], 'TODAS', { motivo: 'EXAMEN' });
    const vistas = await todas();
    expect(vistas.map((c) => c.motivo)).toEqual(['APOYO', 'APOYO', 'EXAMEN', 'EXAMEN', 'EXAMEN', 'EXAMEN']);
    expect(body.data.citas[0].estado).toBe('EN_CURSO');
    expect(vistas[2].serie.programadas_total).toBe(4);
  });

  it('si una de la serie choca al moverse, no se mueve ninguna', async () => {
    const citas = await serie();
    await s.crear({
      fecha: '2027-03-15',
      hora_inicio: '18:00',
      hora_fin: '19:00',
      id_aula: s.aula2,
      alumnos: [s.alumnos[3]],
    });
    const { status, body } = await cambiar(citas[0], 'TODAS', { hora_inicio: '18:00', hora_fin: '19:30' });
    expect([status, body.error.choques.length, body.error.choques[0].fecha]).toEqual([409, 1, '2027-03-15']);
    expect((await todas()).filter((c) => c.hora_inicio === '15:00')).toHaveLength(6);
  });

  it('cancela esta y las siguientes con su motivo, y lo deshace entero', async () => {
    const citas = await serie();
    const hecho = await s.e.ok(
      'post',
      `agenda/citas/${citas[1].id_cita}/cancelar`,
      { version: 1, alcance: 'SIGUIENTES', motivo: 'AVISO_ALUMNO', detalle: 'Se muda de ciudad' },
      coord(),
    );
    expect(hecho.citas.map((c: Fila) => c.estado === 'CANCELADA')).toEqual([false, true, true, true, true, true]);
    expect(hecho.citas[1].cancelacion).toEqual({
      motivo: 'AVISO_ALUMNO',
      detalle: 'Se muda de ciudad',
      fuera_de_plazo: false,
    });
    const atras = await s.e.ok('post', `agenda/operaciones/${hecho.operacion.id}/deshacer`, undefined, coord());
    expect(atras.citas.every((c: Fila) => c.estado === 'PROGRAMADA')).toBe(true);
  });

  it('una cita suelta se convierte en serie', async () => {
    const cita = await s.crear();
    const { body } = await cambiar(cita, 'ESTA', { repeticion: { dias: [1], hasta: '2027-03-15' } });
    expect(fechas(body.data.citas)).toEqual(['03-01', '03-08', '03-15']);
    const otra = await cambiar(body.data.citas[0], 'ESTA', { repeticion: { dias: [2], hasta: '2027-03-15' } });
    expect(otra.body.error).toMatchObject({ code: 'PARAMETRO_INVALIDO', field: 'repeticion' });
    const atras = await s.e.ok('post', `agenda/operaciones/${body.data.operacion.id}/deshacer`, undefined, coord());
    expect(atras.retiradas).toHaveLength(2);
    expect(atras.citas[0]).toMatchObject({ id_cita: cita.id_cita, serie: null });
  });

  it('cruza el fin de año sin perder ni repetir días', async () => {
    const citas = await serie({ fecha: '2027-12-27', repeticion: { dias: [1, 5], hasta: '2028-01-07' } });
    expect(citas.map((c) => c.fecha)).toEqual(['2027-12-27', '2027-12-31', '2028-01-03', '2028-01-07']);
  });

  it('repartida entre tutores y con una excepción: mover y estirar en fin de año, y deshacer', async () => {
    const citas = await serie({ fecha: '2027-12-27', repeticion: { dias: [1, 5], hasta: '2028-01-07' } });
    await cambiar(citas[1], 'ESTA', { fecha: '2027-12-30', hora_inicio: '10:00', hora_fin: '11:30' });
    await cambiar(citas[2], 'ESTA', { id_tutor: s.tutorBeto });
    const ver = async () =>
      (await todasDe('2027-12-20', '2028-01-20')).map((c: Fila) =>
        [c.fecha, c.hora_inicio, c.hora_fin, c.tutor.id].join(' '),
      );
    const antes = await ver();
    const { status, body } = await cambiar(citas[0], 'TODAS', { fecha: '2027-12-28', hora_fin: '17:00' });
    expect(status).toBe(200);
    expect(await ver()).toEqual([
      `2027-12-28 15:00 17:00 ${s.tutorAna}`,
      `2027-12-31 10:00 12:00 ${s.tutorAna}`,
      `2028-01-04 15:00 17:00 ${s.tutorBeto}`,
      `2028-01-08 15:00 17:00 ${s.tutorAna}`,
    ]);
    const deshacer = () =>
      s.e.llamar('post', `agenda/operaciones/${body.data.operacion.id}/deshacer`, undefined, coord());
    // Otra persona cambió un solo día después: se rechaza entero, sin pisar su cambio.
    const enero = body.data.citas.find((c: Fila) => c.fecha === '2028-01-04');
    const suyo = { usuario: s.administracion };
    const cambio = { version: enero.version, cambios: { motivo: 'EXAMEN' } };
    const otra = await s.e.ok('patch', `agenda/citas/${enero.id_cita}`, cambio, suyo);
    const movidas = await ver();
    expect((await deshacer()).body.error).toMatchObject({ code: 'NO_SE_PUEDE_DESHACER' });
    expect(await ver()).toEqual(movidas);
    await s.e.ok('post', `agenda/operaciones/${otra.operacion.id}/deshacer`, undefined, suyo);
    // Al deshacerse el cambio ajeno la versión sigue siendo otra: tampoco se pisa.
    expect((await deshacer()).status).toBe(409);
    const [vuelta] = (await todasDe('2027-12-20', '2028-01-20')).filter((c) => c.fecha === '2027-12-28');
    await cambiar(vuelta, 'TODAS', { fecha: '2027-12-27', hora_fin: '16:30' });
    expect(await ver()).toEqual(antes);
  });
});
