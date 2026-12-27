import { RelojService } from '../../src/modules/avisos/reloj.service';
import type { Fila } from '../etapa1/entorno';
import { clave, pago } from '../etapa3/agenda';
import { Avisos, crearAvisos, otroReloj } from './escenario';

jest.setTimeout(300000);

let s: Avisos;
beforeAll(async () => {
  s = await crearAvisos('inicio_auto');
});
afterAll(() => s?.e.cerrar());

/** Cada prueba usa su propio día: las clases de una no se cruzan con las de otra. */
let numero = 0;
let dia: string;
beforeEach(async () => {
  dia = new Date(Date.UTC(2027, 2, 1 + 3 * numero++)).toISOString().slice(0, 10);
  await s.limpiar();
  await s.reloj(`${dia}T08:00:00`);
});
const crear = (datos: Fila = {}) => s.crear({ fecha: dia, ...datos });

it('inicia a su hora, con la hora programada y sin atribuirla a nadie', async () => {
  const cita = await crear();
  await s.a(`${dia}T14:59:59`);
  expect((await s.estado(cita)).estado).toBe('PROGRAMADA');
  await s.a(`${dia}T15:00:20`);
  expect(await s.estado(cita)).toMatchObject({
    ...{ estado: 'EN_CURSO', iniciada_sola: true, iniciada_por: null, llegada: '15:00:00', id_usuario_creador: null },
    numero: expect.stringMatching(/^CL-2027-/),
  });

  const ruta = `agenda/citas/${cita.id_cita}`;
  const vista = await s.e.ok('get', ruta, undefined, { usuario: s.coordinacion });
  expect(vista).toMatchObject({ iniciada_sola: true, version: 2 });
  const [evento] = await s.e.sql(
    `SELECT id_usuario, datos->>'iniciada_sola' AS sola FROM servicios_educativos.cita_evento
      WHERE id_cita = $1 AND tipo = 'EN_CURSO'`,
    [cita.id_cita],
  );
  expect(evento).toEqual({ id_usuario: null, sola: 'true' });
  const [rastro] = await s.e.sql(
    `SELECT id_usuario, usuario FROM seguridad.auditoria
      WHERE tabla = 'servicios_educativos.cita' AND registro = $1 ORDER BY id_auditoria DESC LIMIT 1`,
    [cita.id_cita],
  );
  expect(rastro).toEqual({ id_usuario: null, usuario: 'sistema' });
});

it('dos relojes a la vez no duplican ni el inicio ni el aviso', async () => {
  const citas = [await crear(), await crear({ id_tutor: s.tutorBeto, id_aula: s.aula2, alumnos: [s.alumnos[1]] })];
  await s.reloj(`${dia}T15:00:10`);
  const otro = otroReloj(s);
  await Promise.all([s.vuelta(), otro.vuelta(), s.vuelta(), otro.vuelta()]);
  // Aun sin el turno, cada parte se puede repetir a la vez.
  const partes = [s.e.app.get(RelojService), otro] as unknown as Array<{ trabajar(): Promise<void> }>;
  await Promise.all(partes.map((reloj) => reloj.trabajar()));

  for (const cita of citas) expect(await s.estado(cita)).toMatchObject({ estado: 'EN_CURSO', version: 2 });
  const [{ clases }] = await s.e.sql(
    `SELECT COUNT(*)::int AS clases FROM servicios_educativos.clase_por_hora WHERE hora_llegada::date = $1`,
    [dia],
  );
  expect(clases).toBe(2);
  expect(await s.tipos(s.coordinacion)).toEqual(['CLASE_EMPIEZA']);
  expect(await s.tipos(s.ana)).toEqual(['CLASE_EMPIEZA']);
});

it('el turno del reloj lo tiene uno solo', async () => {
  const conexion = s.e.db.createQueryRunner();
  await conexion.query('SELECT pg_advisory_lock(6001, 2)');
  try {
    const cita = await crear();
    expect(await s.a(`${dia}T15:00:10`)).toBe(false);
    expect((await s.estado(cita)).estado).toBe('PROGRAMADA');
  } finally {
    await conexion.query('SELECT pg_advisory_unlock(6001, 2)');
    await conexion.release();
  }
});

it('apagado diez minutos: al volver la inicia con su hora', async () => {
  const cita = await crear();
  await s.a(`${dia}T15:10:00`);
  expect(await s.estado(cita)).toMatchObject({ estado: 'EN_CURSO', llegada: '15:00:00' });
});

it('apagado hasta después de la clase: no la inventa, la deja a coordinación', async () => {
  const cita = await crear();
  await s.a(`${dia}T16:30:00`);
  expect((await s.estado(cita)).estado).toBe('PROGRAMADA');
  expect(await s.tipos(s.coordinacion)).toEqual(['CLASE_NO_INICIO']);
  expect(await s.tipos(s.ana)).toEqual([]);
});

it('tutor con otra clase abierta: espera, avisa una vez y empieza al cerrarse la otra', async () => {
  const primera = await crear({ hora_inicio: '15:00', hora_fin: '16:00' });
  const segunda = await crear({ hora_inicio: '16:00', hora_fin: '17:00', alumnos: [s.alumnos[1]] });
  await s.a(`${dia}T15:00:00`);
  await s.a(`${dia}T16:00:30`);
  expect((await s.estado(segunda)).estado).toBe('PROGRAMADA');
  expect(await s.tipos(s.coordinacion)).not.toContain('CLASE_NO_INICIO');
  await s.a(`${dia}T16:05:00`);
  await s.a(`${dia}T16:06:00`);
  expect((await s.tipos(s.coordinacion)).filter((tipo) => tipo === 'CLASE_NO_INICIO')).toHaveLength(1);

  await s.reloj(`${dia}T16:10:00`);
  const alumnos = [pago(s.alumnos[0], { efectivo: '70.00' })];
  const cierre = await s.actuar('tutor', primera, 'cerrar', { version: 2, alumnos });
  expect(cierre.status).toBe(200);
  await s.vuelta();
  // Los minutos que se alargó la primera no se pagan dos veces.
  expect(await s.estado(segunda)).toMatchObject({ estado: 'EN_CURSO', llegada: '16:10:00' });
  // Ya empezó: el pendiente deja de verse.
  expect(await s.tipos(s.coordinacion)).not.toContain('CLASE_NO_INICIO');
});

it('una que falla no frena a las demás', async () => {
  const mala = await crear();
  const buena = await crear({ id_tutor: s.tutorBeto, id_aula: s.aula2, alumnos: [s.alumnos[1]] });
  await s.e.sql(
    `CREATE FUNCTION public.fn_falla() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'falla'; END $f$`,
  );
  await s.e.sql(
    `CREATE TRIGGER trg_falla BEFORE UPDATE ON servicios_educativos.cita FOR EACH ROW
      WHEN (OLD.id_cita = ${Number(mala.id_cita)}) EXECUTE FUNCTION public.fn_falla()`,
  );
  await s.a(`${dia}T15:06:00`);
  await s.e.sql('DROP FUNCTION public.fn_falla() CASCADE');
  expect((await s.estado(mala)).estado).toBe('PROGRAMADA');
  expect((await s.estado(buena)).estado).toBe('EN_CURSO');
  expect(await s.tipos(s.coordinacion)).toContain('CLASE_NO_INICIO');
});

describe('en el mismo segundo', () => {
  it('el tutor toca «Iniciar»: queda iniciada una sola vez y el tutor ve éxito', async () => {
    const cita = await crear();
    await s.reloj(`${dia}T15:00:00`);
    const [respuesta] = await Promise.all([s.actuar('tutor', cita, 'iniciar', { version: 1 }), s.vuelta()]);
    expect([respuesta.status, respuesta.body.data.estado]).toEqual([200, 'EN_CURSO']);
    expect(await s.estado(cita)).toMatchObject({ estado: 'EN_CURSO', version: 2 });
  });

  it('el botón que llega después del reloj también es éxito; otro con una versión vieja, no', async () => {
    const cita = await crear();
    await s.a(`${dia}T15:00:00`);
    const uno = await s.actuar('tutor', cita, 'iniciar', { version: 1 });
    expect([uno.status, uno.body.data.iniciada_sola]).toEqual([200, true]);
    expect((await s.actuar('tutor', cita, 'iniciar', { version: 2 })).status).toBe(409);
  });

  it.each([
    ['cancelar', { version: 1, motivo: 'ERROR_AGENDA' }, 'CANCELADA'],
    ['reprogramar', { version: 1, cambios: { hora_inicio: '17:00', hora_fin: '18:30' } }, 'PROGRAMADA'],
  ])('coordinación decide %s: gana uno de los dos, entero', async (accion, cuerpo, final) => {
    const cita = await crear();
    await s.reloj(`${dia}T15:00:00`);
    const cambiar =
      accion === 'cancelar'
        ? s.actuar('agenda', cita, accion, cuerpo)
        : (s.e.llamar('patch', `agenda/citas/${cita.id_cita}`, cuerpo, {
            ...{ usuario: s.coordinacion, clave: clave() },
          }) as unknown as Promise<Fila>);
    const [respuesta] = await Promise.all([cambiar, s.vuelta()]);
    const { estado } = await s.estado(cita);
    expect([estado, respuesta.status]).toEqual(respuesta.status === 200 ? [final, 200] : ['EN_CURSO', 409]);
  });
});

it('nadie vino tras iniciar sola cuesta y paga lo mismo que sin iniciar', async () => {
  const alumnos = [s.alumnos[0], s.alumnos[1]];
  const resultado = async (cita: Fila) => {
    const vista = await s.e.ok('get', `tutor/citas/${cita.id_cita}`, undefined, { usuario: s.ana });
    expect(vista.acciones).toContain('NADIE_VINO');
    const { status, body } = await s.actuar('tutor', cita, 'nadie-vino', { version: vista.version });
    if (status !== 200) throw new Error(JSON.stringify(body));
    const { estado, pago_tutor_cargo, alumnos: suyos } = body.data;
    return { estado, pago_tutor_cargo, cargos: suyos.map((alumno: Fila) => alumno.cargo) };
  };
  const sinIniciar = await crear({ alumnos, hora_inicio: '09:00', hora_fin: '10:30' });
  await s.reloj(`${dia}T09:20:00`);
  const deHoy = await resultado(sinIniciar);

  const sola = await crear({ alumnos });
  await s.a(`${dia}T15:00:00`);
  const pronto = await s.actuar('tutor', sola, 'nadie-vino', { version: 2 });
  expect(pronto.body.error.code).toBe('AUN_NO_SE_PUEDE_MARCAR');
  await s.reloj(`${dia}T15:20:00`);
  expect(await resultado(sola)).toEqual(deHoy);
  expect(deHoy).toMatchObject({ estado: 'NO_ASISTIO', pago_tutor_cargo: '33.75' });
  // La clase que abrió el reloj queda anulada: el tutor no cobra además los minutos.
  const [{ cobrables }] = await s.e.sql(
    `SELECT COUNT(*)::int AS cobrables FROM servicios_educativos.clase_por_hora
      WHERE hora_llegada::date = $1 AND estado_operativo <> 'ANULADA'`,
    [dia],
  );
  expect(cobrables).toBe(0);
});

it('la que inició el tutor no se marca «nadie vino»', async () => {
  const cita = await crear();
  await s.reloj(`${dia}T15:00:00`);
  await s.actuar('tutor', cita, 'iniciar', { version: 1 });
  await s.reloj(`${dia}T15:20:00`);
  const vista = await s.e.ok('get', `tutor/citas/${cita.id_cita}`, undefined, { usuario: s.ana });
  expect(vista.acciones).not.toContain('NADIE_VINO');
  expect((await s.actuar('tutor', cita, 'nadie-vino', { version: 2 })).status).toBe(409);
});

it('cerrar y cobrar tras iniciar sola es igual que siempre', async () => {
  const cita = await crear();
  await s.a(`${dia}T15:00:00`);
  await s.reloj(`${dia}T16:30:00`);
  const { status, body } = await s.actuar('tutor', cita, 'cerrar', { version: 2, alumnos: [pago(s.alumnos[0])] });
  expect([status, body.data.estado, body.data.alumnos[0].precio]).toEqual([200, 'POR_CONFIRMAR', '105.00']);
  expect((await s.declaracion(cita.id_cita)).alumnos).toHaveLength(1);
});

it('la clase de curso pasa a «En curso» sin tocar asistencia ni ventas', async () => {
  const curso = await s.curso({ fecha_inicio: dia, fecha_fin: '2027-04-30' });
  await s.matricular(curso, s.alumnos[0]);
  const [{ id, fecha }] = await s.e.sql(
    `SELECT id_clase_curso::text AS id, fecha::text AS fecha FROM servicios_educativos.clase_curso
      WHERE id_curso_version = $1 ORDER BY fecha LIMIT 1`,
    [curso],
  );
  const cuentas = () =>
    s.e.sql(`SELECT (SELECT COUNT(*) FROM servicios_educativos.asistencia_clase_curso) AS asistencias,
                    (SELECT COUNT(*) FROM contabilidad.declaracion_cobro) AS cobros,
                    (SELECT COUNT(*) FROM contabilidad.asiento_numero) AS asientos`);
  const sesion = async () =>
    (
      await s.e.sql(
        `SELECT estado, to_char(iniciada_en, 'YYYY-MM-DD HH24:MI:SS') AS iniciada FROM servicios_educativos.clase_curso WHERE id_clase_curso = $1`,
        [id],
      )
    )[0];
  const antes = await cuentas();
  await s.a(`${fecha}T07:59:00`);
  expect(await sesion()).toEqual({ estado: 'Programada', iniciada: null });
  await s.a(`${fecha}T08:01:00`);
  await s.a(`${fecha}T08:02:00`);
  expect(await sesion()).toEqual({ estado: 'En curso', iniciada: `${fecha} 08:01:00` });
  expect(await cuentas()).toEqual(antes);

  // El tutor toma la asistencia como siempre.
  const marcar = await s.e.llamar(
    'put',
    `tutor/clases-curso/${id}/asistencia`,
    { asistencias: [{ id_estudiante: Number(s.alumnos[0]), estado_asistencia: 'Asistió' }] },
    { usuario: s.ana },
  );
  expect(marcar.status).toBe(200);
});

it('mes cerrado: la deja como está y avisa a coordinación una vez', async () => {
  dia = '2027-06-01';
  await s.reloj(`${dia}T08:00:00`);
  const cita = await crear();
  await s.e.sql(
    `INSERT INTO contabilidad.periodo_contable (codigo, anio, mes, fecha_inicio, fecha_fin, estado, fecha_cierre, id_usuario_cierre)
     VALUES ('2027-06', 2027, 6, '2027-06-01', '2027-06-30', 'CERRADO', now(), $1)`,
    [s.contador],
  );
  await s.a(`${dia}T15:01:00`);
  await s.a(`${dia}T15:06:00`);
  await s.a(`${dia}T15:07:00`);
  expect(await s.estado(cita)).toMatchObject({ estado: 'PROGRAMADA', version: 1 });
  expect((await s.tipos(s.coordinacion)).filter((tipo) => tipo === 'CLASE_NO_INICIO')).toHaveLength(1);
});

describe('Arranque y parada', () => {
  it('en pruebas no arranca solo; al cerrar espera la vuelta en marcha y no empieza otra', async () => {
    const reloj = otroReloj(s) as unknown as {
      intervalo?: NodeJS.Timeout;
      enMarcha?: Promise<unknown>;
      onModuleDestroy(): Promise<void>;
      tic(): void;
      vuelta(): Promise<boolean>;
    };
    expect((s.e.app.get(RelojService) as unknown as { intervalo?: unknown }).intervalo).toBeUndefined();
    let soltar: (valor: boolean) => void = () => undefined;
    const vuelta = jest.spyOn(reloj, 'vuelta').mockImplementation(() => new Promise((r) => (soltar = r)));
    reloj.tic();
    reloj.tic();
    expect(vuelta).toHaveBeenCalledTimes(1);
    let parado = false;
    const parada = reloj.onModuleDestroy().then(() => (parado = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(parado).toBe(false);
    soltar(true);
    await parada;
    expect(parado).toBe(true);
  });

  it('detenido, no inicia nada más', async () => {
    dia = '2027-07-01';
    await s.reloj(`${dia}T08:00:00`);
    const cita = await crear();
    await s.reloj(`${dia}T15:00:00`);
    const reloj = otroReloj(s);
    await reloj.onModuleDestroy();
    await reloj.vuelta();
    expect((await s.estado(cita)).estado).toBe('PROGRAMADA');
  });
});
