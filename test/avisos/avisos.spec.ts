import { RelojService } from '../../src/modules/avisos/reloj.service';
import type { Fila } from '../etapa1/entorno';
import { crearFichaTutor, crearUsuario } from '../etapa2/personas';
import { clave } from '../etapa3/agenda';
import { Avisos, crearAvisos, otroReloj } from './escenario';

jest.setTimeout(300000);

let s: Avisos;
beforeAll(async () => {
  s = await crearAvisos('avisos_bandeja');
});
afterAll(() => s?.e.cerrar());

let numero = 0;
let dia: string;
beforeEach(async () => {
  dia = new Date(Date.UTC(2027, 2, 1 + 3 * numero++)).toISOString().slice(0, 10);
  // Cada prueba empieza con la agenda libre de lo anterior.
  await s.limpiar();
  await s.e.sql(`UPDATE servicios_educativos.aviso_preferencia SET clase_pronto = true`);
  await s.reloj(`${dia}T08:00:00`);
});
const crear = (datos: Fila = {}) => s.crear({ fecha: dia, ...datos });
const deBeto = () => ({ id_tutor: s.tutorBeto, id_aula: s.aula2, alumnos: [s.alumnos[1]] });
const manana = () => new Date(Date.parse(dia) + 86_400_000).toISOString().slice(0, 10);

it('quince minutos antes y a la hora, una vez cada uno, al tutor y a coordinación', async () => {
  const cita = await crear();
  await s.a(`${dia}T14:44:00`);
  expect(await s.tipos(s.ana)).toEqual([]);
  for (const hora of ['14:45:00', '14:45:30', '15:00:00', '15:00:30']) await s.a(`${dia}T${hora}`);
  for (const quien of [s.ana, s.coordinacion]) expect(await s.tipos(quien)).toEqual(['CLASE_PRONTO', 'CLASE_EMPIEZA']);
  expect(await s.tipos(s.beto)).toEqual([]);
  expect(await s.tipos(s.contador)).toEqual([]);

  const { no_leidos, data } = await s.bandeja(s.ana);
  expect(no_leidos).toBe(2);
  expect(data[1]).toMatchObject({
    ...{ titulo: 'Clase a las 15:00', enlace: `/calendario?cita=${cita.id_cita}`, leido: null },
    texto: expect.stringMatching(/^Tu clase: /),
  });
  // Instante real: 14:45 en La Paz.
  expect(data[1].creado).toBe(`${dia}T18:45:00Z`);
});

it('al tutor que la inició no se le dice que empezó', async () => {
  const cita = await crear();
  await s.a(`${dia}T14:50:00`);
  await s.actuar('tutor', cita, 'iniciar', { version: 1 });
  await s.a(`${dia}T15:00:00`);
  expect(await s.tipos(s.ana)).toEqual(['CLASE_PRONTO']);
  expect(await s.tipos(s.coordinacion)).toEqual(['CLASE_PRONTO', 'CLASE_EMPIEZA']);
});

it('varias a la misma hora: coordinación recibe un solo resumen', async () => {
  await crear();
  await crear(deBeto());
  await s.a(`${dia}T14:50:00`);
  const { data } = await s.bandeja(s.coordinacion);
  expect(data).toHaveLength(1);
  expect(data[0]).toMatchObject({ titulo: '2 clases a las 15:00', enlace: `/calendario?fecha=${dia}` });
  expect((await s.bandeja(s.ana)).data).toHaveLength(1);
});

it('quien es tutor y coordina recibe uno solo', async () => {
  const ambos = await crearUsuario(s.e, ['TUTOR_DOCENTE', 'COORDINADOR_ACADEMICO']);
  const ficha = String(await crearFichaTutor(s.e, ambos));
  await crear({ id_tutor: ficha });
  await s.a(`${dia}T14:50:00`);
  const { data } = await s.bandeja(ambos);
  expect(data).toHaveLength(1);
  expect(data[0].texto).toMatch(/^Tu clase: /);
});

it('movida: el aviso viejo se retira, no sale al equipo y avisa a la hora nueva', async () => {
  const cita = await crear();
  await s.sesion(s.ana);
  await s.registrar(s.ana, { canal: 'IOS', token: 'ab'.repeat(32) });
  s.responde.con = () => ({ estado: 503 });
  await s.a(`${dia}T14:50:00`);
  expect(s.salidas).toHaveLength(1);
  const mover = await s.e.llamar(
    'patch',
    `agenda/citas/${cita.id_cita}`,
    { version: 1, cambios: { hora_inicio: '17:00', hora_fin: '18:30' } },
    { usuario: s.coordinacion, clave: clave() },
  );
  expect(mover.status).toBe(200);
  s.responde.con = () => ({ estado: 200 });
  await s.a(`${dia}T14:55:00`);
  await s.a(`${dia}T15:00:00`);
  // Salen el intento que falló y el del cambio; el viejo, ya retirado, no se reintenta.
  const titulo = ({ cuerpo }: (typeof s.salidas)[number]) => JSON.parse(cuerpo.toString()).aps.alert.title;
  expect(s.salidas.map(titulo)).toEqual(['Clase a las 15:00', 'Tu clase cambió de hora']);
  expect(await s.tipos(s.ana)).toEqual(['CLASE_MOVIDA']);
  await s.a(`${dia}T16:45:00`);
  expect((await s.bandeja(s.ana)).data.map((aviso) => aviso.titulo)).toEqual([
    'Clase a las 17:00',
    'Tu clase cambió de hora',
  ]);
});

it('cancelada o pasada a otro tutor: deja de verse', async () => {
  const cancelada = await crear();
  await s.a(`${dia}T14:50:00`);
  await s.actuar('agenda', cancelada, 'cancelar', { version: 1, motivo: 'ERROR_AGENDA' });
  await s.a(`${dia}T14:51:00`);
  // Lo pendiente de esa clase se retira; queda que se canceló.
  expect([await s.tipos(s.ana), await s.tipos(s.coordinacion)]).toEqual([['CLASE_CANCELADA'], []]);

  const { id_cita } = await crear({ hora_inicio: '18:00', hora_fin: '19:00' });
  await s.a(`${dia}T17:50:00`);
  expect(await s.tipos(s.ana)).toEqual(['CLASE_CANCELADA', 'CLASE_PRONTO']);
  const { status, body } = await s.e.llamar(
    'patch',
    `agenda/citas/${id_cita}`,
    { version: 1, cambios: { id_tutor: s.tutorBeto } },
    { usuario: s.coordinacion, clave: clave() },
  );
  if (status !== 200) throw new Error(JSON.stringify(body));
  await s.a(`${dia}T17:51:00`);
  expect([await s.tipos(s.ana), await s.tipos(s.beto)]).toEqual([
    ['CLASE_CANCELADA', 'CLASE_QUITADA'],
    ['CLASE_ASIGNADA', 'CLASE_PRONTO'],
  ]);
});

it('sin cerrar: 15 minutos después avisa a los dos; al día siguiente, solo a coordinación', async () => {
  await crear();
  await s.a(`${dia}T15:00:00`);
  await s.a(`${dia}T16:44:00`);
  expect(await s.tipos(s.ana)).toEqual(['CLASE_EMPIEZA']);
  await s.a(`${dia}T16:45:00`);
  expect(await s.tipos(s.ana)).toEqual(['CLASE_EMPIEZA', 'FALTA_CERRAR']);
  expect(await s.tipos(s.coordinacion)).toEqual(['CLASE_EMPIEZA', 'FALTA_CERRAR']);
  await s.limpiar();
  await s.a(`${manana()}T08:00:00`);
  expect([await s.tipos(s.ana), await s.tipos(s.coordinacion)]).toEqual([[], ['FALTA_CERRAR']]);
});

it('apagado un día entero: no llegan los de ayer, solo lo que sigue pendiente', async () => {
  await crear();
  await crear({ ...deBeto(), hora_inicio: '10:00', hora_fin: '11:00' });
  await s.a(`${manana()}T09:00:00`);
  expect(await s.tipos(s.ana)).toEqual([]);
  expect([...new Set(await s.tipos(s.coordinacion))]).toEqual(['CLASE_NO_INICIO']);
  await s.limpiar();
  await s.a(`${manana()}T18:00:00`);
  expect(await s.tipos(s.coordinacion)).toEqual([]);
});

it('curso: avisa la clase, la asistencia que falta y que termina', async () => {
  const curso = await s.curso({ fecha_inicio: '2027-05-01', fecha_fin: '2027-05-31' });
  await s.matricular(curso, s.alumnos[0]);
  const [{ id }] = await s.e.sql(
    `SELECT id_clase_curso::text AS id FROM servicios_educativos.clase_curso WHERE id_curso_version = $1 AND fecha = '2027-05-04'`,
    [curso],
  );
  await s.a('2027-05-04T08:00:00');
  const [suyo] = (await s.bandeja(s.ana)).data;
  expect(suyo).toMatchObject({ tipo: 'CLASE_EMPIEZA', enlace: `/tutor/cursos/${id}` });
  expect((await s.bandeja(s.coordinacion)).data[0].enlace).toBe(`/calendario?curso=${id}`);
  await s.a('2027-05-04T10:15:00');
  expect(await s.tipos(s.ana)).toEqual(['CLASE_EMPIEZA', 'FALTA_ASISTENCIA']);
  await s.e.ok(
    'put',
    `tutor/clases-curso/${id}/asistencia`,
    { asistencias: [{ id_estudiante: Number(s.alumnos[0]), estado_asistencia: 'Asistió' }] },
    { usuario: s.ana },
  );
  await s.vuelta();
  expect(await s.tipos(s.ana)).toEqual(['CLASE_EMPIEZA']);

  // El último martes es el 25: avisa desde el 18, de día y una sola vez.
  const termina = async (momento: string) => {
    await s.a(momento);
    return (await s.tipos(s.coordinacion)).filter((tipo) => tipo === 'CURSO_TERMINA').length;
  };
  expect(await termina('2027-05-17T12:00:00')).toBe(0);
  expect(await termina('2027-05-18T07:59:00')).toBe(0);
  expect(await termina('2027-05-18T08:00:00')).toBe(1);
  expect(await termina('2027-05-26T12:00:00')).toBe(1);
  expect((await s.tipos(s.ana)).includes('CURSO_TERMINA')).toBe(false);

  // Si se decide no repetirlo, ya no hay nada que avisar.
  await s.e.sql(`UPDATE servicios_educativos.curso_version SET no_repetir_en = now() WHERE id_curso_version = $1`, [
    curso,
  ]);
  expect(await termina('2027-05-26T12:05:00')).toBe(0);
});

it('un curso sin matriculados no reclama asistencia', async () => {
  await s.curso({ fecha_inicio: '2027-07-01', fecha_fin: '2027-07-31' });
  await s.a('2027-07-06T10:20:00');
  expect(await s.tipos(s.ana)).toEqual([]);
});

describe('La bandeja es de cada quien', () => {
  it('nadie ve ni marca los de otra persona', async () => {
    await crear();
    await s.a(`${dia}T14:50:00`);
    const [suyo] = (await s.bandeja(s.ana)).data;
    expect((await s.bandeja(s.beto)).data).toEqual([]);
    const leer = (usuario: number, cuerpo: Fila) => s.e.llamar('post', 'avisos/leer', cuerpo, { usuario });
    await leer(s.beto, { ids: [suyo.id] });
    await leer(s.beto, { todos: true });
    expect((await s.bandeja(s.ana)).no_leidos).toBe(1);
    expect((await s.e.llamar('get', 'avisos', undefined, { usuario: null })).status).toBe(401);
    // Pedir los de otro no cambia nada: la persona sale de la sesión.
    const ajenos = await s.e.ok('get', `avisos?id_persona=${s.ana}`, undefined, { usuario: s.beto });
    expect(ajenos.data).toEqual([]);

    expect((await leer(s.ana, { ids: [suyo.id] })).body.data).toEqual({ no_leidos: 0 });
    expect((await s.bandeja(s.ana)).data[0].leido).toBe(`${dia}T18:50:00Z`);
    expect((await leer(s.ana, {})).status).toBe(400);
    expect((await leer(s.ana, { ids: ['uno'] })).status).toBe(400);
  });

  it('por partes, con lo que manda la pantalla', async () => {
    await crear({ hora_inicio: '09:00', hora_fin: '09:30' });
    await crear({ hora_inicio: '11:00', hora_fin: '11:30' });
    await s.a(`${dia}T08:50:00`);
    await s.a(`${dia}T10:50:00`);
    const pagina = (query: string) => s.e.llamar('get', `avisos?${query}`, undefined, { usuario: s.ana });
    const [ultimo] = (await pagina('limite=1')).body.data.data;
    expect(ultimo.titulo).toBe('Clase a las 11:00');
    const resto = (await pagina(`limite=30&antes_de=${ultimo.id}`)).body.data.data;
    expect(resto.map(({ id }: Fila) => Number(id) < Number(ultimo.id))).not.toContain(false);
    expect((await pagina('antes_de=x')).status).toBe(400);
  });

  it('las preferencias se respetan y se guardan de a una', async () => {
    const ruta = 'avisos/preferencias';
    const todas = { clase_pronto: true, minutos_antes: 15, clase_empieza: true, pendientes: true, curso_termina: true };
    expect(await s.e.ok('get', ruta, undefined, { usuario: s.ana })).toEqual(todas);
    await s.e.ok('put', ruta, { minutos_antes: 60 }, { usuario: s.ana });
    expect(await s.e.ok('put', ruta, { clase_empieza: false }, { usuario: s.ana })).toEqual({
      ...todas,
      ...{ minutos_antes: 60, clase_empieza: false },
    });
    expect((await s.e.llamar('put', ruta, { minutos_antes: 7 }, { usuario: s.ana })).status).toBe(400);
    await crear();
    await s.a(`${dia}T14:00:00`);
    expect([await s.tipos(s.ana), await s.tipos(s.coordinacion)]).toEqual([['CLASE_PRONTO'], []]);
    await s.a(`${dia}T15:00:00`);
    expect(await s.tipos(s.ana)).toEqual(['CLASE_PRONTO']);
  });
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
    const cita = await crear();
    await s.reloj(`${dia}T15:00:00`);
    const reloj = otroReloj(s);
    await reloj.onModuleDestroy();
    await reloj.vuelta();
    expect((await s.estado(cita)).estado).toBe('PROGRAMADA');
  });
});
