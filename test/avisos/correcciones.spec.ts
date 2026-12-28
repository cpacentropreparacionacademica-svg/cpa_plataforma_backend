import { RelojService } from '../../src/modules/avisos/reloj.service';
import type { Fila } from '../etapa1/entorno';
import { crearFichaTutor, crearUsuario } from '../etapa2/personas';
import { clave } from '../etapa3/agenda';
import { navegador } from './equipos';
import { Avisos, crearAvisos } from './escenario';

jest.setTimeout(300000);

let s: Avisos;
beforeAll(async () => {
  s = await crearAvisos('avisos_corregidos');
});
afterAll(() => s?.e.cerrar());

let numero = 0;
let dia: string;
beforeEach(async () => {
  dia = new Date(Date.UTC(2027, 2, 1 + 3 * numero++)).toISOString().slice(0, 10);
  await s.limpiar();
  await s.reloj(`${dia}T08:00:00`);
});
const crear = (datos: Fila = {}) => s.crear({ fecha: dia, ...datos });
const deBeto = () => ({ id_tutor: s.tutorBeto, id_aula: s.aula2, alumnos: [s.alumnos[1]] });
const conEquipo = async (usuario: number, letra = 'ab') => {
  await s.sesion(usuario);
  expect((await s.registrar(usuario, { canal: 'IOS', token: letra.repeat(32) })).status).toBe(201);
};
const cancelar = (cita: Fila) => s.actuar('agenda', cita, 'cancelar', { version: 1, motivo: 'ERROR_AGENDA' });
const cambiar = async ({ id_cita }: Fila, version: number, cambios: Fila) => {
  const cuerpo = { version, cambios };
  const quien = { usuario: s.coordinacion, clave: clave() };
  const { status, body } = await s.e.llamar('patch', `agenda/citas/${id_cita}`, cuerpo, quien);
  if (status !== 200) throw new Error(JSON.stringify(body));
};
const enviados = () => s.salidas.map(({ cuerpo }) => JSON.parse(cuerpo.toString()).aps.alert);

describe('Un resumen al que le cae una clase', () => {
  it('ya enviado: se corrige en la bandeja y no suena otra vez', async () => {
    await conEquipo(s.coordinacion);
    const queda = await crear();
    const cae = await crear(deBeto());
    await s.a(`${dia}T14:50:00`);
    expect(enviados().map(({ title }) => title)).toEqual(['2 clases a las 15:00']);
    await cancelar(cae);
    await s.a(`${dia}T14:51:00`);
    const { data, no_leidos } = await s.bandeja(s.coordinacion);
    expect([data.length, no_leidos]).toEqual([1, 1]);
    expect(data[0]).toMatchObject({
      titulo: 'Clase a las 15:00',
      enlace: `/calendario?cita=${queda.id_cita}`,
      texto: expect.not.stringContaining(' y '),
    });
    expect(s.salidas).toHaveLength(1);
  });

  it('sin enviar todavía: sale ya corregido', async () => {
    await conEquipo(s.coordinacion);
    await crear();
    const cae = await crear(deBeto());
    s.responde.con = () => ({ estado: 503 });
    await s.a(`${dia}T14:50:00`);
    await cancelar(cae);
    s.responde.con = () => ({ estado: 200 });
    await s.a(`${dia}T14:51:00`);
    expect(enviados().map(({ title }) => title)).toEqual(['2 clases a las 15:00', 'Clase a las 15:00']);
  });
});

describe('Lo que vuelve a ser cierto se avisa otra vez', () => {
  it('al deshacer una cancelación', async () => {
    await conEquipo(s.ana);
    const cita = await crear();
    await s.a(`${dia}T14:46:00`);
    const { body } = await cancelar(cita);
    await s.a(`${dia}T14:47:00`);
    expect(await s.tipos(s.ana)).toEqual(['CLASE_CANCELADA']);
    await s.e.ok(
      'post',
      `agenda/operaciones/${body.data.operacion.id}/deshacer`,
      {},
      { usuario: s.coordinacion, clave: clave() },
    );
    await s.a(`${dia}T14:48:00`);
    await s.a(`${dia}T14:49:00`);
    expect(await s.tipos(s.ana)).toEqual(['CLASE_CANCELADA', 'CLASE_REPUESTA', 'CLASE_PRONTO']);
    expect(s.salidas).toHaveLength(4);
  });

  it('al moverla y volver', async () => {
    const cita = await crear();
    await s.a(`${dia}T14:46:00`);
    await cambiar(cita, 1, { hora_inicio: '17:00', hora_fin: '18:30' });
    await s.a(`${dia}T14:47:00`);
    await cambiar(cita, 2, { hora_inicio: '15:00', hora_fin: '16:30' });
    await s.a(`${dia}T14:48:00`);
    expect((await s.bandeja(s.ana)).data.map(({ titulo }) => titulo)).toEqual([
      'Clase a las 15:00',
      ...['Tu clase cambió de hora', 'Tu clase cambió de hora'],
    ]);
    expect((await s.bandeja(s.coordinacion)).data).toHaveLength(1);
  });

  it('la que cayó de un resumen, sola', async () => {
    await crear();
    const cae = await crear(deBeto());
    await s.a(`${dia}T14:46:00`);
    await cambiar(cae, 1, { hora_inicio: '17:00', hora_fin: '18:30' });
    await s.a(`${dia}T14:47:00`);
    await cambiar(cae, 2, { hora_inicio: '15:00', hora_fin: '16:30' });
    await s.a(`${dia}T14:48:00`);
    expect((await s.bandeja(s.coordinacion)).data.map(({ enlace }) => enlace)[0]).toBe(
      `/calendario?cita=${cae.id_cita}`,
    );
    expect((await s.bandeja(s.coordinacion)).data).toHaveLength(2);
  });
});

it('quien es tutor y coordina deja de leer «Tu clase» cuando pasa a otro', async () => {
  const ambos = await crearUsuario(s.e, ['TUTOR_DOCENTE', 'COORDINADOR_ACADEMICO']);
  const cita = await crear({ id_tutor: String(await crearFichaTutor(s.e, ambos)) });
  await s.a(`${dia}T14:46:00`);
  expect((await s.bandeja(ambos)).data[0].texto).toMatch(/^Tu clase: /);
  await cambiar(cita, 1, { id_tutor: s.tutorBeto });
  await s.a(`${dia}T14:47:00`);
  const { data } = await s.bandeja(ambos);
  expect(data.map(({ tipo }) => tipo)).toEqual(['CLASE_QUITADA', 'CLASE_PRONTO']);
  expect(data[1].texto).not.toMatch(/^Tu clase/);
});

describe('CLASE_NO_INICIO dice por qué', () => {
  const motivo = async () =>
    (await s.bandeja(s.coordinacion)).data.filter(({ tipo }) => tipo === 'CLASE_NO_INICIO').map(({ texto }) => texto);

  it('el tutor tiene otra abierta; y al resolverse no cambia lo que se dijo', async () => {
    await crear({ hora_inicio: '14:00', hora_fin: '15:00' });
    await crear({ alumnos: [s.alumnos[1]] });
    await s.a(`${dia}T14:00:00`);
    await s.a(`${dia}T15:05:00`);
    expect(await motivo()).toEqual([expect.stringContaining('de las 15:00: el tutor tiene otra clase abierta.')]);
    await s.a(`${dia}T17:00:00`);
    expect(await motivo()).toEqual([expect.stringContaining('el tutor tiene otra clase abierta')]);
  });

  it('pasó su hora con el servidor apagado', async () => {
    await crear();
    await s.a(`${dia}T18:00:00`);
    expect(await motivo()).toEqual([expect.stringContaining('de las 15:00: pasó su hora sin iniciarse.')]);
  });

  it('el mes está cerrado', async () => {
    dia = '2027-06-01';
    await s.reloj(`${dia}T08:00:00`);
    await crear();
    await s.e.sql(
      `INSERT INTO contabilidad.periodo_contable (codigo, anio, mes, fecha_inicio, fecha_fin, estado, fecha_cierre, id_usuario_cierre)
       VALUES ('2027-06', 2027, 6, '2027-06-01', '2027-06-30', 'CERRADO', now(), $1)`,
      [s.contador],
    );
    await s.a(`${dia}T15:06:00`);
    expect(await motivo()).toEqual([expect.stringContaining('de las 15:00: el mes ya está cerrado.')]);
  });
});

it('un envío que no termina no retrasa los inicios', async () => {
  const reloj = s.e.app.get(RelojService) as unknown as {
    tic(): void;
    enMarcha?: Promise<void>;
    enviando?: Promise<void>;
  };
  const envios = (reloj as unknown as { envios: { enviar(): Promise<number> } }).envios;
  let soltar: (enviados: number) => void = () => undefined;
  const enviar = jest.spyOn(envios, 'enviar').mockImplementation(() => new Promise((r) => (soltar = r)));
  const tic = async () => {
    reloj.tic();
    await reloj.enMarcha;
  };
  await tic();
  const cita = await crear();
  await s.reloj(`${dia}T15:00:05`);
  await tic();
  expect((await s.estado(cita)).estado).toBe('EN_CURSO');
  // Y tampoco se juntan dos envíos.
  expect(enviar).toHaveBeenCalledTimes(1);
  soltar(0);
  await reloj.enviando;
  enviar.mockRestore();
});

it('una prueba por minuto y persona, aunque se toque dos veces a la vez', async () => {
  const probar = async (usuario: number) => (await s.e.llamar('post', 'avisos/prueba', undefined, { usuario })).status;
  expect((await Promise.all([probar(s.ana), probar(s.ana), probar(s.ana)])).sort()).toEqual([200, 429, 429]);
  expect(await probar(s.beto)).toBe(200);
  await s.reloj(`${dia}T08:01:00`);
  expect(await probar(s.ana)).toBe(200);
});

it('registrar otra vez el mismo equipo sin cambios no escribe nada', async () => {
  await s.sesion(s.ana);
  const { alta } = navegador();
  const rastro = async () =>
    (
      await s.e.sql(
        `SELECT COUNT(*)::int AS n FROM seguridad.auditoria WHERE tabla = 'servicios_educativos.aviso_dispositivo'`,
      )
    )[0].n;
  const primero = await s.registrar(s.ana, alta);
  const antes = await rastro();
  const segundo = await s.registrar(s.ana, alta);
  expect([segundo.status, segundo.body.data]).toEqual([201, primero.body.data]);
  expect(await rastro()).toBe(antes);
  await s.registrar(s.ana, { ...alta, nombre: 'Otro nombre' });
  expect(await rastro()).toBe(antes + 1);
});
