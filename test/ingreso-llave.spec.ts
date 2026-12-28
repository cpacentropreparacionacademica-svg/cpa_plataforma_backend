import { randomBytes } from 'crypto';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { Celular, celular, SITIO, Trampa } from './support/llave-simulada';
import { createTestApp } from './support/test-app';
import { createTestUser, deleteTestUsers, TestUser } from './support/test-users';

const IDS = { ana: 990321, beto: 990322 };
const NO_VALIDO = { status: 401, body: { error: { code: 'EQUIPO_NO_VALIDO' } } };
const RETO_MALO = { status: 400, body: { error: { code: 'RETO_NO_VALIDO' } } };
const LLAVE_MALA = { status: 400, body: { error: { code: 'LLAVE_NO_VALIDA' } } };
const DIA = 86400000;

describe('Entrar con la huella desde el navegador', () => {
  let app: INestApplication;
  let espejo: INestApplication;
  let db: DataSource;
  const u = {} as Record<keyof typeof IDS, TestUser>;

  const http = (en = app) => request(en.getHttpServer());
  const post = (url: string, token: string, body: object = {}) =>
    http().post(`/api/${url}`).set('X-Session-Token', token).send(body);
  const get = (url: string, token: string) => http().get(`/api/${url}`).set('X-Session-Token', token);
  const login = async (user: TestUser, extra: object = {}) => {
    const r = await http()
      .post('/api/auth/publicAuth/login')
      .send({ nombre_usuario: user.username, password: user.password, ...extra });
    expect(r.status).toBe(201);
    return { token: r.body.data.sessionToken as string, equipo: r.body.data.deviceToken as string };
  };
  const pedirActivar = async (token: string) => {
    const r = await post('auth/privateAuth/equipos/llave/opciones', token);
    expect(r.status).toBe(200);
    return r.body.data as Record<string, unknown> & { challenge: string };
  };
  const mandarActivar = (token: string, respuesta: object, nombre = 'Android') =>
    post('auth/privateAuth/equipos/llave', token, { nombre, respuesta });
  const activar = async (user: TestUser, extra: object = {}, trampa: Trampa = {}) => {
    const sesion = await login(user, extra);
    const c = celular();
    const r = await mandarActivar(sesion.token, c.crear((await pedirActivar(sesion.token)).challenge, trampa));
    expect(r.status).toBe(201);
    expect(r.body.data.credencial).toBe(c.id);
    return { ...sesion, c, vence: r.body.data.vence as string };
  };
  const reto = async (en = app) => {
    const r = await http(en).post('/api/auth/publicAuth/login-llave/opciones').send({});
    expect(r.status).toBe(200);
    return r.body.data.challenge as string;
  };
  const mandar = (respuesta: object, en = app) => http(en).post('/api/auth/publicAuth/login-llave').send({ respuesta });
  const entrar = async (c: Celular, trampa: Trampa = {}) => mandar(c.firmar(await reto(), trampa));
  const equipos = (persona: number) =>
    db.query(`SELECT * FROM seguridad.equipo_confianza WHERE id_persona = $1 ORDER BY id_equipo`, [persona]) as Promise<
      Array<Record<string, unknown>>
    >;
  const abiertas = async (persona: number) =>
    (
      await db.query(`SELECT count(*)::int AS n FROM seguridad.sesion WHERE id_persona = $1 AND esta_activa`, [persona])
    )[0].n as number;

  beforeAll(async () => {
    app = await createTestApp({ LOGIN_RATE_LIMIT_IP_MAX: '1000', LOGIN_RATE_LIMIT_MAX: '100', ...SITIO });
    espejo = await createTestApp();
    db = app.get(DataSource);
  }, 60000);
  beforeEach(async () => {
    u.ana = await createTestUser(db, IDS.ana, ['TUTOR_DOCENTE']);
    u.beto = await createTestUser(db, IDS.beto, ['TUTOR_DOCENTE']);
  });
  afterAll(async () => {
    if (db?.isInitialized) await deleteTestUsers(db, Object.values(IDS));
    await espejo?.close();
    await app?.close();
  });

  describe('activar', () => {
    it('pide la huella en el propio celular, y queda entre los equipos por 30 días desde la clave', async () => {
      const { token } = await login(u.ana);
      const opciones = await pedirActivar(token);
      expect(opciones).toMatchObject({
        rp: { id: 'localhost', name: 'CPA' },
        attestation: 'none',
        authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required' },
      });
      // Lo que queda en el celular no lleva el número de la persona.
      const usuario = (opciones.user as { id: string }).id;
      expect(Buffer.from(usuario, 'base64url').toString()).not.toContain(u.ana.id);
      const { token: suya, vence } = await activar(u.ana);
      const [{ desde }] = await db.query(
        `SELECT max(timestamp_login) AS desde FROM seguridad.sesion WHERE id_persona = $1`,
        [IDS.ana],
      );
      expect(new Date(vence).getTime() - new Date(desde).getTime()).toBe(30 * DIA);
      expect((await get('auth/privateAuth/equipos', suya)).body.data).toMatchObject([
        { nombre: 'Android', este_equipo: true, ultimo_uso: null, vence },
      ]);
    });

    it('exige la clave recién escrita al pedir y al activar, y no vale una sesión abierta con la huella', async () => {
      const { token } = await login(u.ana);
      const { challenge } = await pedirActivar(token);
      await db.query(
        `UPDATE seguridad.sesion SET timestamp_login = now() - interval '11 minutes' WHERE id_persona = $1`,
        [IDS.ana],
      );
      const vieja = { status: 403, body: { error: { code: 'CLAVE_RECIENTE' } } };
      expect(await post('auth/privateAuth/equipos/llave/opciones', token)).toMatchObject(vieja);
      expect(await mandarActivar(token, celular().crear(challenge))).toMatchObject(vieja);
      expect(await equipos(IDS.ana)).toHaveLength(0);
      const { c } = await activar(u.ana);
      const { sessionToken } = (await entrar(c)).body.data;
      expect(await post('auth/privateAuth/equipos/llave/opciones', sessionToken)).toMatchObject(vieja);
    });

    it('no acepta otro sitio, otro dominio, sin verificar a la persona ni una firma de otra cosa', async () => {
      const { token } = await login(u.ana);
      const trampas: Trampa[] = [
        { origen: 'https://otro.example' },
        { origen: 'http://localhost:5174' },
        { rpId: 'otro.example' },
        { sinVerificar: true },
        { tipo: 'webauthn.get' },
      ];
      for (const trampa of trampas) {
        const r = await mandarActivar(token, celular().crear((await pedirActivar(token)).challenge, trampa));
        expect(r).toMatchObject(LLAVE_MALA);
      }
      expect(await equipos(IDS.ana)).toHaveLength(0);
    });

    it('el reto es de la sesión que lo pidió, sirve una vez y no vale el de entrar', async () => {
      const [ana, beto] = [await login(u.ana), await login(u.beto)];
      const { challenge } = await pedirActivar(ana.token);
      expect(await mandarActivar(beto.token, celular().crear(challenge))).toMatchObject(RETO_MALO);
      expect(await mandarActivar(ana.token, celular().crear(await reto()))).toMatchObject(RETO_MALO);
      expect((await mandarActivar(ana.token, celular().crear(challenge))).status).toBe(201);
      expect(await mandarActivar(ana.token, celular().crear(challenge))).toMatchObject(RETO_MALO);
      expect(await equipos(IDS.beto)).toHaveLength(0);
    });

    it('la llave de una persona no se puede poner a nombre de otra', async () => {
      const { c } = await activar(u.ana);
      const { token } = await login(u.beto);
      const r = await mandarActivar(token, c.crear((await pedirActivar(token)).challenge));
      expect(r).toMatchObject(LLAVE_MALA);
      expect(JSON.stringify(r.body)).not.toMatch(/selector|credencial|equipo_/i);
      expect(await equipos(IDS.beto)).toHaveLength(0);
      expect((await entrar(c)).body.data.user.id_persona).toBe(String(IDS.ana));
    });

    it('el mismo navegador se reemplaza y con más de diez se olvida el menos usado', async () => {
      const a = await activar(u.ana);
      const b = await activar(u.ana, { device_token: a.equipo });
      expect(await entrar(a.c)).toMatchObject(NO_VALIDO);
      const segundo = await activar(u.ana);
      expect((await entrar(b.c)).status).toBe(201);
      for (let i = 0; i < 9; i += 1) await activar(u.ana);
      expect((await equipos(IDS.ana)).filter((e) => !e.revocado)).toHaveLength(10);
      expect(await entrar(segundo.c)).toMatchObject(NO_VALIDO);
    });
  });

  describe('entrar', () => {
    it('responde como el ingreso con clave, por cualquiera de las dos API', async () => {
      const a = await activar(u.ana);
      const conClave = await http()
        .post('/api/auth/publicAuth/login')
        .send({ nombre_usuario: u.ana.username, password: u.ana.password });
      // El reto lo da una y lo comprueba la otra.
      const r = await mandar(a.c.firmar(await reto(app)), espejo);
      expect(r.status).toBe(201);
      expect(r.headers['set-cookie'][0]).toMatch(/HttpOnly/);
      const claves = (data: object) =>
        Object.keys(data)
          .filter((c) => c !== 'deviceToken')
          .sort();
      expect(claves(r.body.data)).toEqual(claves(conClave.body.data));
      expect((await get('auth/privateAuth/me', r.body.data.sessionToken)).body.data.user.id_persona).toBe(
        String(IDS.ana),
      );
      expect((await get('auth/privateAuth/equipos', r.body.data.sessionToken)).body.data).toMatchObject([
        { este_equipo: true, ultimo_uso: expect.any(String), vence: a.vence },
      ]);
    });

    it('la misma respuesta no entra dos veces, ni a la vez ni después', async () => {
      const { c } = await activar(u.ana);
      const respuesta = c.firmar(await reto());
      const estados = (await Promise.all([1, 2, 3, 4, 5].map(() => mandar(respuesta)))).map((r) => r.status).sort();
      expect(estados).toEqual([201, 400, 400, 400, 400]);
      expect(await mandar(respuesta)).toMatchObject(RETO_MALO);
      expect(await abiertas(IDS.ana)).toBe(2);
    });

    it('un reto vencido, inventado o pedido para activar no sirve', async () => {
      const { c, token } = await activar(u.ana);
      const viejo = await reto();
      await db.query(`UPDATE seguridad.reto_llave SET vence = now() - interval '1 second'`);
      expect(await mandar(c.firmar(viejo))).toMatchObject(RETO_MALO);
      expect(await mandar(c.firmar(randomBytes(32).toString('base64url')))).toMatchObject(RETO_MALO);
      expect(await mandar(c.firmar((await pedirActivar(token)).challenge))).toMatchObject(RETO_MALO);
      // Pedir otro limpia los vencidos.
      await reto();
      const [{ n }] = await db.query(`SELECT count(*)::int AS n FROM seguridad.reto_llave WHERE vence < now()`);
      expect(n).toBe(0);
    });

    it('un reto dura cinco minutos y no se guarda tal cual', async () => {
      const dado = await reto();
      const filas = await db.query(
        `SELECT reto_hash, extract(epoch FROM vence - clock_timestamp())::int AS queda FROM seguridad.reto_llave ORDER BY vence DESC LIMIT 1`,
      );
      expect(filas[0].reto_hash).not.toBe(dado);
      expect(filas[0].queda).toBeGreaterThan(280);
      expect(filas[0].queda).toBeLessThanOrEqual(300);
    });

    it('otro sitio, sin huella, otra llave, otro tipo o una desconocida: siempre el mismo error', async () => {
      const [a, b] = [await activar(u.ana), await activar(u.beto)];
      const ajena = b.c.firmar(await reto());
      const cuerpos = [
        await entrar(a.c, { origen: 'https://otro.example' }),
        await entrar(a.c, { rpId: 'otro.example' }),
        await entrar(a.c, { sinVerificar: true }),
        await entrar(a.c, { tipo: 'webauthn.create' }),
        // Firmado con la llave de Beto, diciendo ser la de Ana.
        await mandar({ ...ajena, id: a.c.id, rawId: a.c.id }),
        await entrar(celular()),
      ].map((r) => {
        expect(r).toMatchObject(NO_VALIDO);
        return r.body.message as string;
      });
      expect(new Set(cuerpos).size).toBe(1);
      expect(await abiertas(IDS.ana)).toBe(1);
      expect((await entrar(a.c)).status).toBe(201);
    });

    it('algo sin forma se rechaza sin error del servidor', async () => {
      for (const respuesta of [{}, { id: 7 }, { id: 'x', response: null }, { id: 'x'.repeat(5000) }]) {
        expect(await mandar(respuesta)).toMatchObject(RETO_MALO);
      }
      expect((await http().post('/api/auth/publicAuth/login-llave').send({ respuesta: 'x' })).status).toBe(400);
      const { c } = await activar(u.ana);
      const buena = c.firmar(await reto());
      for (const cambio of [{ signature: 5 }, { authenticatorData: 'AA' }]) {
        const { challenge } = { challenge: await reto() };
        const otra = c.firmar(challenge);
        expect(await mandar({ ...otra, response: { ...otra.response, ...cambio } })).toMatchObject(NO_VALIDO);
      }
      expect((await mandar(buena)).status).toBe(201);
    });

    it('si el celular lleva la cuenta de usos, una cuenta que no avanza no entra', async () => {
      const { c } = await activar(u.ana, {}, { contador: 1 });
      expect((await entrar(c, { contador: 5 })).status).toBe(201);
      for (const contador of [5, 4, 0]) expect(await entrar(c, { contador })).toMatchObject(NO_VALIDO);
      expect((await entrar(c, { contador: 6 })).status).toBe(201);
    });

    it('el identificador de la llave no sirve como credencial de la app ni la revoca', async () => {
      const { c } = await activar(u.ana);
      const credencial = `${c.id.slice(0, 32)}.${'b'.repeat(64)}`;
      expect(await http().post('/api/auth/publicAuth/login-equipo').send({ credencial })).toMatchObject(NO_VALIDO);
      expect((await entrar(c)).status).toBe(201);
    });

    it('un fallo queda en la auditoría, sin la llave', async () => {
      const { c } = await activar(u.ana);
      await entrar(c, { sinVerificar: true });
      const rastro = (await db.query(
        `SELECT a::text AS fila FROM seguridad.auditoria a ORDER BY id_auditoria DESC LIMIT 20`,
      )) as Array<{ fila: string }>;
      const texto = rastro.map(({ fila }) => fila).join('\n');
      expect(texto).toContain('INGRESO_FALLIDO');
      expect(texto).not.toContain(c.id);
    });
  });

  describe('deja de valer', () => {
    it('al vencer el plazo, y escribir la clave en el mismo navegador lo renueva sin otra llave', async () => {
      const { c, equipo } = await activar(u.ana);
      await db.query(
        `UPDATE seguridad.equipo_confianza SET vence = now() - interval '1 second' WHERE id_persona = $1`,
        [IDS.ana],
      );
      expect(await entrar(c)).toMatchObject(NO_VALIDO);
      const renovar = (token: string) => post('auth/privateAuth/equipos/llave/renovar', token, { credencial: c.id });
      // Desde otro navegador, u otra persona, no.
      expect((await renovar((await login(u.ana)).token)).status).toBe(404);
      expect((await renovar((await login(u.beto)).token)).status).toBe(404);
      const { token } = await login(u.ana, { device_token: equipo });
      const r = await renovar(token);
      expect(r.status).toBe(200);
      expect(new Date(r.body.data.vence).getTime()).toBeGreaterThan(Date.now() + 29.9 * DIA);
      const dentro = await entrar(c);
      expect(dentro.status).toBe(201);
      // Sin escribir la clave no hay plazo nuevo.
      expect((await renovar(dentro.body.data.sessionToken)).status).toBe(403);
    });

    it('al cambiar la clave, al desactivar la cuenta y al quitarlo; ya no se renueva', async () => {
      const [a, b] = [await activar(u.ana), await activar(u.beto)];
      const [{ id }] = (await get('auth/privateAuth/equipos', b.token)).body.data;
      expect((await post(`auth/privateAuth/equipos/${id}/quitar`, b.token)).status).toBe(200);
      expect(await entrar(b.c)).toMatchObject(NO_VALIDO);
      const otra = await login(u.beto, { device_token: b.equipo });
      expect((await post('auth/privateAuth/equipos/llave/renovar', otra.token, { credencial: b.c.id })).status).toBe(
        404,
      );

      const cambio = await post('auth/privateAuth/change-password', a.token, {
        current_password: u.ana.password,
        new_password: `Prueba-${randomBytes(12).toString('base64url')}`,
      });
      expect(cambio.status).toBe(201);
      expect(await entrar(a.c)).toMatchObject(NO_VALIDO);
      expect(await equipos(IDS.ana)).toMatchObject([{ motivo: 'CAMBIO_CLAVE' }]);

      const c = await activar(u.beto);
      await db.query(`UPDATE persona.persona_usuario SET estado_registro = 'Inactivo' WHERE id_persona = $1`, [
        IDS.beto,
      ]);
      expect(await entrar(c.c)).toMatchObject(NO_VALIDO);
    });

    it('si la clave cambia a la vez que se entra, no queda ninguna sesión', async () => {
      for (let i = 0; i < 6; i += 1) {
        const { c } = await activar(u.ana);
        const respuesta = c.firmar(await reto());
        await Promise.all([
          mandar(respuesta).then((r) => expect([201, 401]).toContain(r.status)),
          db.query(
            `UPDATE persona.persona_usuario SET contrasena_hash = contrasena_hash || ' ' WHERE id_persona = $1`,
            [IDS.ana],
          ),
        ]);
        expect(await abiertas(IDS.ana)).toBe(0);
        u.ana = await createTestUser(db, IDS.ana, ['TUTOR_DOCENTE']);
      }
    });
  });
});
