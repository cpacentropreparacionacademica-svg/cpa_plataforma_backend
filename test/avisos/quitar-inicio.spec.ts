import type { Fila } from '../etapa1/entorno';
import { clave, ocupacionDe, pago } from '../etapa3/agenda';
import { Avisos, crearAvisos } from './escenario';

jest.setTimeout(300000);

/** El reloj inició la clase, pero el tutor no llegó: coordinación la cancela o la cambia. */
let s: Avisos;
beforeAll(async () => {
  s = await crearAvisos('quitar_inicio');
});
afterAll(() => s?.e.cerrar());

let numero = 0;
let dia: string;
beforeEach(async () => {
  dia = new Date(Date.UTC(2027, 2, 1 + 3 * numero++)).toISOString().slice(0, 10);
  await s.limpiar();
  await s.reloj(`${dia}T08:00:00`);
});

const sola = async (datos: Fila = {}) => {
  const cita = await s.crear({ fecha: dia, ...datos });
  await s.a(`${dia}T15:00:10`);
  expect(await s.estado(cita)).toMatchObject({ estado: 'EN_CURSO', iniciada_sola: true, version: 2 });
  await s.reloj(`${dia}T15:12:00`);
  return cita;
};
const cambiar = ({ id_cita }: Fila, cambios: Fila, version = 2, puerta: 'agenda' | 'tutor' = 'agenda') =>
  s.e.llamar(
    'patch',
    `${puerta}/citas/${id_cita}`,
    { version, cambios },
    { usuario: puerta === 'agenda' ? s.coordinacion : s.ana, clave: clave() },
  );
const cancelar = (cita: Fila, motivo = 'NO_PUEDE_TUTOR') =>
  s.actuar('agenda', cita, 'cancelar', { version: 2, motivo });
const deshacer = (id: string) =>
  s.e.llamar('post', `agenda/operaciones/${id}/deshacer`, {}, { usuario: s.coordinacion, clave: clave() });
const clases = () =>
  s.e.sql(
    `SELECT id_tutor::text AS tutor, estado_operativo AS estado, to_char(hora_llegada, 'HH24:MI') AS llegada
       FROM servicios_educativos.clase_por_hora WHERE hora_llegada::date = $1 ORDER BY id_clase`,
    [dia],
  );
const porPagar = async () =>
  (
    await s.e.sql(`SELECT COUNT(*)::int AS n FROM contabilidad.v_pendientes_pago_tutor WHERE hora_llegada::date = $1`, [
      dia,
    ])
  )[0].n;

it('coordinación ve las acciones; el tutor, las de siempre', async () => {
  const { id_cita } = await sola();
  const acciones = async (puerta: string, usuario: number) =>
    (await s.e.ok('get', `${puerta}/citas/${id_cita}`, undefined, { usuario })).acciones;
  expect(await acciones('agenda', s.coordinacion)).toEqual(
    expect.arrayContaining(['EDITAR', 'REPROGRAMAR', 'CANCELAR']),
  );
  for (const accion of ['EDITAR', 'REPROGRAMAR', 'CANCELAR'])
    expect(await acciones('tutor', s.ana)).not.toContain(accion);
  expect((await s.actuar('tutor', { id_cita }, 'cancelar', { version: 2, motivo: 'NO_PUEDE_TUTOR' })).status).toBe(409);
  expect((await cambiar({ id_cita }, { id_aula: s.aula2 }, 2, 'tutor')).status).toBe(409);
});

it('cancelada porque el tutor no puede: sin cargo, sin pago, con tutor y aula libres', async () => {
  const cita = await sola();
  const { numero: suyo } = await s.estado(cita);
  const { status, body } = await cancelar(cita);
  expect([status, body.data.citas[0].estado]).toEqual([200, 'CANCELADA']);
  const [vista] = body.data.citas;
  expect(vista).toMatchObject({ pago_tutor_cargo: null, declaracion: null, numero_clase: suyo });
  expect(vista.alumnos[0].cargo).toBeNull();
  expect(vista.cancelacion.fuera_de_plazo).toBe(false);
  expect(await clases()).toEqual([{ tutor: s.tutorAna, estado: 'ANULADA', llegada: '15:00' }]);
  expect(await porPagar()).toBe(0);
  expect(await ocupacionDe(s.e, cita.id_cita)).toBe(0);
  // El lugar quedó libre: la misma hora, tutor y aula se pueden volver a usar.
  const otra = await s.crear({ fecha: dia, hora_inicio: '15:30', hora_fin: '16:30' });
  await s.a(`${dia}T15:30:10`);
  expect((await s.estado(otra)).estado).toBe('EN_CURSO');
  expect((await s.estado(cita)).estado).toBe('CANCELADA');
});

it('un motivo con cargo cuesta lo mismo que en una programada', async () => {
  const con = async (cita: Fila, version: number) => {
    const { body } = await s.actuar('agenda', cita, 'cancelar', { version, motivo: 'AVISO_ALUMNO' });
    const [{ pago_tutor_cargo, alumnos, cancelacion }] = body.data.citas;
    return { pago_tutor_cargo, cargo: alumnos[0].cargo, tarde: cancelacion.fuera_de_plazo };
  };
  const programada = await s.crear({ fecha: dia, hora_inicio: '09:00', hora_fin: '10:30' });
  await s.reloj(`${dia}T09:12:00`);
  const deSiempre = await con(programada, 1);
  expect(deSiempre.tarde).toBe(true);
  expect(await con(await sola(), 2)).toEqual(deSiempre);
});

it('pasada a otro tutor: el reloj la inicia con él, con el mismo número, y el primero queda libre', async () => {
  const cita = await sola();
  const { numero: suyo } = await s.estado(cita);
  const { status, body } = await cambiar(cita, { id_tutor: s.tutorBeto, id_aula: s.aula2 });
  if (status !== 200) throw new Error(JSON.stringify(body));
  expect(body.data.citas[0]).toMatchObject({ estado: 'PROGRAMADA', iniciada_sola: false, tutor: { id: s.tutorBeto } });
  await s.vuelta();
  expect(await s.estado(cita)).toMatchObject({ estado: 'EN_CURSO', iniciada_sola: true, numero: suyo });
  expect(await clases()).toEqual([
    { tutor: s.tutorAna, estado: 'ANULADA', llegada: '15:00' },
    { tutor: s.tutorBeto, estado: 'ABIERTA', llegada: '15:00' },
  ]);
  expect(await s.tipos(s.beto)).toEqual(['CLASE_EMPIEZA']);
  expect(await s.tipos(s.ana)).toEqual([]);

  // Se cierra y se cobra como cualquiera, y solo el segundo tutor cobra.
  await s.reloj(`${dia}T16:30:00`);
  const { version } = await s.estado(cita);
  const cierre = await s.e.llamar(
    'post',
    `tutor/citas/${cita.id_cita}/cerrar`,
    { version, alumnos: [pago(s.alumnos[0])] },
    { usuario: s.beto, clave: clave() },
  );
  expect([cierre.status, cierre.body.data.numero_clase]).toEqual([200, suyo]);
});

it('movida a más tarde el mismo día: espera su hora nueva', async () => {
  const cita = await sola();
  expect((await cambiar(cita, { hora_inicio: '17:00', hora_fin: '18:30' })).status).toBe(200);
  await s.vuelta();
  expect(await s.estado(cita)).toMatchObject({ estado: 'PROGRAMADA', iniciada_sola: false, llegada: null });
  await s.a(`${dia}T17:00:10`);
  expect(await s.estado(cita)).toMatchObject({ estado: 'EN_CURSO', llegada: '17:00:00' });
});

it('reprogramada para otro día: la original queda sin clase ni pago', async () => {
  const cita = await sola();
  const manana = new Date(Date.parse(dia) + 86_400_000).toISOString().slice(0, 10);
  const { status, body } = await s.actuar('agenda', cita, 'reprogramar', {
    ...{ version: 2, fecha: manana, hora_inicio: '15:00', hora_fin: '16:30', motivo: 'El tutor no llegó' },
  });
  if (status !== 200 && status !== 201) throw new Error(JSON.stringify(body));
  expect((await s.estado(cita)).estado).toBe('REPROGRAMADA');
  expect(await clases()).toEqual([{ tutor: s.tutorAna, estado: 'ANULADA', llegada: '15:00' }]);
  expect(await porPagar()).toBe(0);
});

it('un choque lo deja todo como estaba', async () => {
  const cita = await sola();
  await s.crear({ fecha: dia, id_tutor: s.tutorBeto, id_aula: s.aula2, alumnos: [s.alumnos[1]], hora_inicio: '15:30' });
  expect((await cambiar(cita, { id_tutor: s.tutorBeto })).body.error.code).toBe('CHOQUE_DE_AGENDA');
  expect(await s.estado(cita)).toMatchObject({ estado: 'EN_CURSO', version: 2, llegada: '15:00:00' });
});

it('después de pasada su hora también se cancela, y no se vuelve a iniciar', async () => {
  const cita = await sola();
  await s.reloj(`${dia}T19:00:00`);
  expect((await cancelar(cita)).status).toBe(200);
  await s.vuelta();
  expect((await s.estado(cita)).estado).toBe('CANCELADA');
  expect(await porPagar()).toBe(0);
});

describe('Deshacer', () => {
  it('la cancelación: vuelve a estar programada y el reloj la inicia', async () => {
    const cita = await sola();
    const { body } = await cancelar(cita);
    await s.vuelta();
    expect((await deshacer(body.data.operacion.id)).status).toBe(200);
    expect(await s.estado(cita)).toMatchObject({ estado: 'PROGRAMADA', iniciada_sola: false, llegada: null });
    await s.vuelta();
    expect(await s.estado(cita)).toMatchObject({ estado: 'EN_CURSO', llegada: '15:00:00' });
    expect((await clases()).map(({ estado }) => estado)).toEqual(['ANULADA', 'ABIERTA']);
  });

  it('un cambio que el reloj ya volvió a iniciar', async () => {
    const cita = await sola();
    const { body } = await cambiar(cita, { id_tutor: s.tutorBeto, id_aula: s.aula2 });
    await s.vuelta();
    const vuelta = await deshacer(body.data.operacion.id);
    if (vuelta.status !== 200) throw new Error(JSON.stringify(vuelta.body));
    expect(vuelta.body.data.citas[0]).toMatchObject({ estado: 'PROGRAMADA', tutor: { id: s.tutorAna } });
    await s.vuelta();
    expect((await clases()).filter(({ estado }) => estado === 'ABIERTA')).toEqual([
      { tutor: s.tutorAna, estado: 'ABIERTA', llegada: '15:00' },
    ]);
  });
});

describe('Con el cierre', () => {
  it('empezado por el tutor: ya no se cancela ni se cambia', async () => {
    const cita = await sola();
    expect((await s.actuar('tutor', cita, 'cierre', {})).status).toBeLessThan(300);
    expect((await cancelar(cita)).body.error.code).toBe('CIERRE_EMPEZADO');
    expect((await cambiar(cita, { id_tutor: s.tutorBeto })).body.error.code).toBe('CIERRE_EMPEZADO');
    const vista = await s.e.ok('get', `agenda/citas/${cita.id_cita}`, undefined, { usuario: s.coordinacion });
    expect(vista.acciones).not.toContain('CANCELAR');
  });

  it('abierto por coordinación, por mirar: no impide nada y no deja rastro en el cierre de después', async () => {
    const cita = await sola();
    const abierto = await s.actuar('agenda', cita, 'cierre', {});
    expect(abierto.status).toBeLessThan(300);
    const vista = await s.e.ok('get', `agenda/citas/${cita.id_cita}`, undefined, { usuario: s.coordinacion });
    expect(vista.acciones).toEqual(expect.arrayContaining(['EDITAR', 'REPROGRAMAR', 'CANCELAR']));
    expect((await cambiar(cita, { id_aula: s.aula2 })).status).toBe(200);
    await s.vuelta();

    // El tutor sí llegó: cierra a su hora, no a la que se anotó al mirar.
    await s.reloj(`${dia}T16:30:00`);
    const { version } = await s.estado(cita);
    const cierre = await s.actuar('tutor', cita, 'cierre', {});
    expect(cierre.body.data.hora_fin_real).toBe(`${dia}T16:30:00`);
    const { status, body } = await s.actuar('tutor', cita, 'cerrar', {
      ...{ version, id_cierre: cierre.body.data.id_cierre, alumnos: [pago(s.alumnos[0])] },
    });
    expect([status, body.data.estado, body.data.hora_fin_real]).toEqual([200, 'POR_CONFIRMAR', `${dia}T16:30:00`]);
  });

  it('abierto por coordinación: también se cancela', async () => {
    const cita = await sola();
    await s.actuar('agenda', cita, 'cierre', {});
    expect((await cancelar(cita)).status).toBe(200);
  });

  it('el tutor lo abre justo cuando coordinación cancela: gana uno, entero', async () => {
    const abrir = (cita: Fila) => s.actuar('tutor', cita, 'cierre', {});
    for (const primero of ['tutor', 'coordinación']) {
      const cita = await sola(primero === 'tutor' ? {} : { id_aula: s.aula2, alumnos: [s.alumnos[1]] });
      const [apertura, cancelacion] =
        primero === 'tutor'
          ? await Promise.all([abrir(cita), cancelar(cita)])
          : (await Promise.all([cancelar(cita), abrir(cita)])).reverse();
      const abrio = apertura.status < 300;
      expect(cancelacion.status).toBe(abrio ? 409 : 200);
      expect((await s.estado(cita)).estado).toBe(abrio ? 'EN_CURSO' : 'CANCELADA');
      const [{ cierres }] = await s.e.sql(
        `SELECT COUNT(*)::int AS cierres FROM servicios_educativos.cita_cierre WHERE id_cita = $1`,
        [cita.id_cita],
      );
      expect(cierres).toBe(abrio ? 1 : 0);
      // La siguiente vuelta del bucle usa otro día, con el tutor libre.
      dia = new Date(Date.parse(dia) + 86_400_000).toISOString().slice(0, 10);
      await s.reloj(`${dia}T08:00:00`);
    }
  });

  it('en el mismo segundo que el tutor cierra: gana uno, entero', async () => {
    const cita = await sola();
    const [cierre, cancelacion] = await Promise.all([
      s.actuar('tutor', cita, 'cerrar', { version: 2, alumnos: [pago(s.alumnos[0], { efectivo: '105.00' })] }),
      cancelar(cita),
    ]);
    expect([cierre.status, cancelacion.status].sort()).toEqual([200, 409]);
    const { estado } = await s.estado(cita);
    expect([estado, (await clases())[0].estado]).toEqual(
      cierre.status === 200 ? ['POR_CONFIRMAR', 'CERRADA'] : ['CANCELADA', 'ANULADA'],
    );
  });
});

it('la que inició el tutor no se cancela, y la base tampoco lo deja', async () => {
  const cita = await s.crear({ fecha: dia });
  await s.reloj(`${dia}T15:00:00`);
  await s.actuar('tutor', cita, 'iniciar', { version: 1 });
  expect((await cancelar(cita)).status).toBe(409);
  await expect(
    s.e.sql(`UPDATE servicios_educativos.cita SET estado = 'PROGRAMADA', id_clase = NULL WHERE id_cita = $1`, [
      cita.id_cita,
    ]),
  ).rejects.toThrow(/no puede pasar/);
});

it('registrada después como dictada conserva el número', async () => {
  const cita = await sola();
  const { numero: suyo } = await s.estado(cita);
  await cambiar(cita, { hora_inicio: '15:30', hora_fin: '16:30' });
  await s.reloj(`${dia}T17:00:00`);
  const { version } = await s.estado(cita);
  const { status, body } = await s.actuar('agenda', cita, 'registrar-dictada', {
    ...{ version, hora_inicio_real: `${dia}T15:30`, hora_fin_real: `${dia}T16:30`, motivo_en_lugar: 'Sin señal' },
    alumnos: [pago(s.alumnos[0], { efectivo: '70.00' })],
  });
  if (status !== 200) throw new Error(JSON.stringify(body));
  expect(body.data).toMatchObject({ estado: 'POR_CONFIRMAR', numero_clase: suyo });
});
