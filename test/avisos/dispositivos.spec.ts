import { randomUUID } from 'crypto';
import { AuthRepository } from '../../src/modules/auth/auth.repository';
import { EnvioService } from '../../src/modules/avisos/envio/envio.service';
import { crearPersona } from '../etapa1/datos';
import type { Fila } from '../etapa1/entorno';
import { Avisos, crearAvisos } from './escenario';
import { navegador, variablesDePrueba } from './equipos';

jest.setTimeout(300000);

let s: Avisos;
const variables = variablesDePrueba();
beforeAll(async () => {
  s = await crearAvisos('avisos_equipos', variables);
});
afterAll(() => s?.e.cerrar());

const DIA = '2027-03-01';
beforeEach(async () => {
  await s.limpiar();
  await s.reloj(`${DIA}T08:00:00`);
});

const equipos = async (): Promise<Fila[]> =>
  s.e.sql(
    `SELECT id_persona::int AS persona, direccion FROM servicios_educativos.aviso_dispositivo ORDER BY id_dispositivo`,
  );
const envios = () =>
  s.e.sql(`SELECT estado, intentos, respuesta FROM servicios_educativos.aviso_envio ORDER BY id_envio`);
const probar = (usuario: number) => s.e.ok('post', 'avisos/prueba', undefined, { usuario });

it('dice qué canales hay', async () => {
  expect(await s.e.ok('get', 'avisos/llave', undefined, { usuario: s.ana })).toEqual({
    ...{ web: variables.AVISOS_WEB_PUBLICA, ios: true },
  });
  const sin = (falta: string) =>
    new EnvioService(
      s.e.db,
      {} as never,
      {
        get: (nombre: string) => (nombre === falta ? undefined : variables[nombre]),
      } as never,
    ).llave();
  expect(sin('AVISOS_WEB_CONTACTO')).toEqual({ web: null, ios: true });
  expect(sin('APNS_APP')).toEqual({ web: variables.AVISOS_WEB_PUBLICA, ios: false });
});

it('el aviso sale a los equipos de la persona, sin nombres de alumnos ni importes', async () => {
  await s.sesion(s.ana);
  const chrome = navegador();
  await s.registrar(s.ana, chrome.alta);
  await s.registrar(s.ana, { canal: 'IOS', token: 'AB'.repeat(32), nombre: 'iPhone' });
  const [{ nombres, apellidos }] = await s.e.sql(
    `SELECT nombres, apellidos FROM persona.persona WHERE id_persona = $1`,
    [s.alumnos[0]],
  );
  const { id_cita } = await s.crear({ fecha: DIA });
  await s.a(`${DIA}T14:45:00`);
  await s.vuelta();
  expect(s.salidas.map(({ url }) => url).sort()).toEqual([
    `https://api.push.apple.com/3/device/${'ab'.repeat(32)}`,
    chrome.endpoint,
  ]);
  const ios = s.salidas.find(({ url }) => url.includes('apple')) as { cuerpo: Buffer };
  const cuerpo = JSON.parse(ios.cuerpo.toString());
  expect(cuerpo).toEqual({
    aps: { alert: { title: 'Clase a las 15:00', body: expect.any(String) }, sound: 'default' },
    ...{ id: expect.any(String), tipo: 'CLASE_PRONTO', enlace: `/calendario?cita=${id_cita}` },
  });
  for (const dato of [nombres, apellidos, '105', '70.00', 'Bs']) expect(cuerpo.aps.alert.body).not.toContain(dato);
  expect(await envios()).toEqual(Array(2).fill({ estado: 'ENVIADO', intentos: 1, respuesta: 201 }));
  await s.actuar('agenda', { id_cita }, 'cancelar', { version: 1, motivo: 'ERROR_AGENDA' });
});

it('no guarda direcciones de fuera de la lista ni claves rotas', async () => {
  await s.sesion(s.ana);
  const { alta } = navegador();
  for (const datos of [
    { ...alta, endpoint: 'https://127.0.0.1/abc' },
    { ...alta, endpoint: 'http://fcm.googleapis.com/abc' },
    { ...alta, endpoint: 'https://fcm.googleapis.com.example.com/abc' },
    { ...alta, endpoint: undefined },
    { ...alta, auth: 'corta' },
    { canal: 'IOS', token: '../otra-ruta' },
    { canal: 'IOS' },
  ]) {
    expect((await s.registrar(s.ana, datos)).status).toBe(422);
  }
  expect((await s.registrar(s.ana, { canal: 'OTRO' })).status).toBe(400);
  expect(await equipos()).toEqual([]);
});

it('una dirección ajena que ya estuviera guardada tampoco se usa', async () => {
  await s.sesion(s.ana);
  await s.registrar(s.ana, navegador().alta);
  await s.e.sql(`UPDATE servicios_educativos.aviso_dispositivo SET direccion = 'https://127.0.0.1/abc'`);
  expect(await probar(s.ana)).toEqual({ dispositivos: 1, enviados: 0 });
  expect(s.salidas).toEqual([]);
  expect(await equipos()).toEqual([]);
});

it('un equipo es de la última persona que lo registró, y lo pendiente de la anterior no le llega', async () => {
  const { alta, endpoint } = navegador();
  await s.sesion(s.ana);
  await s.sesion(s.beto);
  await s.registrar(s.ana, alta);
  s.responde.con = () => ({ estado: 503 });
  await probar(s.ana);
  await s.registrar(s.beto, alta);
  expect(await equipos()).toEqual([{ persona: s.beto, direccion: endpoint }]);
  s.salidas.length = 0;
  await s.a(`${DIA}T08:02:00`);
  expect(s.salidas).toEqual([]);

  // Quien ya no lo tiene no puede quitarlo; quien lo tiene, sí.
  const quitar = (usuario: number) => s.e.ok('post', 'avisos/dispositivos/quitar', { endpoint }, { usuario });
  await quitar(s.ana);
  expect(await equipos()).toHaveLength(1);
  await quitar(s.beto);
  expect(await equipos()).toEqual([]);
});

it('varios registros a la vez del mismo equipo: todos responden bien, también al cambiar de sesión', async () => {
  for (let ronda = 0; ronda < 15; ronda++) {
    const { alta } = navegador();
    for (let sesion = 0; sesion < 2; sesion++) {
      const id = await s.sesion(s.ana);
      const respuestas = await Promise.all(Array.from({ length: 6 }, () => s.registrar(s.ana, alta)));
      expect(respuestas.map(({ status }) => status)).toEqual(Array(6).fill(201));
      expect(new Set(respuestas.map(({ body }) => body.data.id)).size).toBe(1);
      const guardado = await s.e.sql(
        `SELECT id_sesion::text AS sesion FROM servicios_educativos.aviso_dispositivo WHERE direccion = $1`,
        [alta.endpoint],
      );
      expect(guardado).toEqual([{ sesion: id }]);
    }
  }
});

describe('Deja de recibir', () => {
  const alta = async (usuario: number, equipo?: string) => {
    const id = await s.sesion(usuario, equipo);
    expect((await s.registrar(usuario, navegador().alta)).status).toBe(201);
    return id;
  };
  const cerrar = (id: string) => s.e.sql(`UPDATE seguridad.sesion SET esta_activa = false WHERE id_sesion = $1`, [id]);

  it('al cerrar sesión, solo ese equipo', async () => {
    const primera = await alta(s.ana);
    await alta(s.ana);
    await cerrar(primera);
    expect(await equipos()).toHaveLength(1);
  });

  it('al cerrar una sesión nueva en el mismo equipo', async () => {
    await alta(s.ana, 'equipo-de-ana');
    await cerrar(await s.sesion(s.ana, 'equipo-de-ana'));
    expect(await equipos()).toEqual([]);
  });

  it('al cambiar la clave, los demás equipos; el que la cambió sigue', async () => {
    await alta(s.ana);
    const actual = await alta(s.ana);
    await s.e.app.get(AuthRepository).setPassword({
      ...{ idPersona: String(s.ana), newPassword: randomUUID(), mustChange: false, keepSessionId: actual },
    } as never);
    expect(await equipos()).toHaveLength(1);
    const [{ id_sesion }] = await s.e.sql(`SELECT id_sesion::text FROM servicios_educativos.aviso_dispositivo`);
    expect(id_sesion).toBe(actual);
  });

  it('al desactivar la cuenta', async () => {
    const persona = await crearPersona(s.e, 'Cuenta');
    await s.e.sql(
      `INSERT INTO persona.persona_usuario (id_persona, nombre_usuario, contrasena_hash) VALUES ($1, 'cuenta-que-sale', 'x')`,
      [persona],
    );
    await alta(persona);
    await s.e.sql(`UPDATE persona.persona_usuario SET estado_registro = 'Inactivo' WHERE id_persona = $1`, [persona]);
    expect(await equipos()).toEqual([]);
  });

  it('y con la sesión ya cerrada no se registra', async () => {
    await cerrar(await s.sesion(s.ana));
    expect((await s.registrar(s.ana, navegador().alta)).status).toBe(401);
    expect(await equipos()).toEqual([]);
  });
});

describe('Entrega', () => {
  beforeEach(async () => {
    await s.sesion(s.ana);
    await s.registrar(s.ana, navegador().alta);
  });

  it.each([404, 410])('%s da de baja el equipo', async (estado) => {
    s.responde.con = () => ({ estado });
    expect(await probar(s.ana)).toEqual({ dispositivos: 1, enviados: 0 });
    expect(await equipos()).toEqual([]);
  });

  it.each([
    [403, 'BadEnvironmentKeyInToken', 1, 'FALLIDO'],
    [404, 'BadPath', 1, 'FALLIDO'],
    [400, 'BadDeviceToken', 0, undefined],
    [410, 'Unregistered', 0, undefined],
  ])('iPhone %s %s: quedan %s equipos', async (estado, motivo, quedan, final) => {
    await s.limpiar();
    await s.registrar(s.ana, { canal: 'IOS', token: 'cd'.repeat(32) });
    s.responde.con = () => ({ estado, motivo });
    expect(await probar(s.ana)).toEqual({ dispositivos: 1, enviados: 0 });
    expect(await equipos()).toHaveLength(quedan);
    expect((await envios())[0]?.estado).toBe(final);
    await s.a(`${DIA}T08:03:00`);
    expect(s.salidas).toHaveLength(1);
  });

  it('una falla pasajera se reintenta con espera, y se rinde', async () => {
    s.responde.con = () => ({ estado: 503 });
    await s.e.sql(
      `INSERT INTO servicios_educativos.aviso (id_persona, tipo, titulo, texto, enlace, creado, vence)
       SELECT $1, 'PRUEBA', 'Prueba', 'Prueba', '/calendario', t, t + interval '1 day'
         FROM (SELECT servicios_educativos.fn_agenda_ahora() AT TIME ZONE 'America/La_Paz' AS t) x`,
      [s.ana],
    );
    await s.e.sql(
      `INSERT INTO servicios_educativos.aviso_envio (id_aviso, id_dispositivo, proximo)
       SELECT id_aviso, id_dispositivo, creado FROM servicios_educativos.aviso, servicios_educativos.aviso_dispositivo`,
    );
    const salidasA = async (momento: string) => {
      await s.a(`${DIA}T${momento}`);
      return s.salidas.length;
    };
    expect(await salidasA('08:00:00')).toBe(1);
    expect(await salidasA('08:00:20')).toBe(1);
    expect(await salidasA('08:00:30')).toBe(2);
    expect(await salidasA('08:02:29')).toBe(2);
    expect(await salidasA('08:02:30')).toBe(3);
    expect(await salidasA('08:11:00')).toBe(4);
    expect(await envios()).toEqual([{ estado: 'FALLIDO', intentos: 4, respuesta: 503 }]);
    expect(await salidasA('12:00:00')).toBe(4);
  });

  it('un rechazo definitivo no se reintenta ni da de baja', async () => {
    s.responde.con = () => ({ estado: 400 });
    await probar(s.ana);
    expect(await envios()).toEqual([{ estado: 'FALLIDO', intentos: 1, respuesta: 400 }]);
    expect(await equipos()).toHaveLength(1);
  });

  it('lo vencido y lo ya leído no se envían', async () => {
    s.responde.con = () => ({ estado: 503 });
    await probar(s.ana);
    await s.a(`${DIA}T08:06:00`);
    expect(s.salidas).toHaveLength(1);
    expect((await envios())[0].estado).toBe('VENCIDO');

    await probar(s.ana);
    await s.e.ok('post', 'avisos/leer', { todos: true }, { usuario: s.ana });
    await s.a(`${DIA}T08:07:00`);
    expect(s.salidas).toHaveLength(2);
  });

  it('dos servidores a la vez no lo envían dos veces', async () => {
    s.responde.con = () => ({ estado: 503 });
    await probar(s.ana);
    s.salidas.length = 0;
    s.responde.con = () => ({ estado: 201 });
    await s.reloj(`${DIA}T08:01:00`);
    const envio = s.e.app.get(EnvioService);
    await Promise.all([envio.enviar(), envio.enviar(), envio.enviar()]);
    expect(s.salidas).toHaveLength(1);
  });

  it('las claves del equipo no quedan en la auditoría', async () => {
    const rastro = JSON.stringify(
      await s.e.sql(`SELECT * FROM seguridad.auditoria WHERE tabla = 'servicios_educativos.aviso_dispositivo'`),
    );
    const [{ direccion, p256dh, auth }] = await s.e.sql(
      `SELECT direccion, p256dh, auth FROM servicios_educativos.aviso_dispositivo`,
    );
    expect(rastro).toContain('Chrome');
    for (const secreto of [direccion, p256dh, auth]) expect(rastro).not.toContain(secreto);
  });
});

it('cada persona guarda sus diez equipos más recientes', async () => {
  await s.sesion(s.ana);
  for (let i = 0; i < 12; i++) await s.registrar(s.ana, navegador().alta);
  expect(await equipos()).toHaveLength(10);
});
