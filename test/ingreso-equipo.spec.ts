import { randomBytes } from 'crypto';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createTestApp } from './support/test-app';
import { createTestUser, deleteTestUsers, TestUser } from './support/test-users';

const IDS = { ana: 990301, beto: 990302, soporte: 990303, jefa: 990304 };
const NO_VALIDO = { status: 401, body: { error: { code: 'EQUIPO_NO_VALIDO' } } };

describe('Entrar desde un equipo de confianza', () => {
  let app: INestApplication;
  let db: DataSource;
  const u = {} as Record<keyof typeof IDS, TestUser>;

  const http = () => request(app.getHttpServer());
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
  const registrar = (token: string, nombre = 'iPhone de prueba') => post('auth/privateAuth/equipos', token, { nombre });
  const nuevo = async (user: TestUser) => {
    const sesion = await login(user);
    const r = await registrar(sesion.token);
    expect(r.status).toBe(201);
    return { ...sesion, credencial: r.body.data.credencial as string, vence: r.body.data.vence as string };
  };
  const entrar = (credencial: string) => http().post('/api/auth/publicAuth/login-equipo').send({ credencial });
  const pasar = async (credencial: string) => {
    const r = await entrar(credencial);
    expect(r.status).toBe(201);
    return r.body.data as { credencial: string; sessionToken: string };
  };
  const equipos = (persona: number) =>
    db.query(`SELECT * FROM seguridad.equipo_confianza WHERE id_persona = $1 ORDER BY id_equipo`, [persona]) as Promise<
      Array<Record<string, unknown>>
    >;
  const pasanMinutos = (persona: number) =>
    db.query(
      `UPDATE seguridad.equipo_confianza SET anterior_hasta = now() - interval '1 second' WHERE id_persona = $1`,
      [persona],
    );

  beforeAll(async () => {
    app = await createTestApp({ LOGIN_RATE_LIMIT_IP_MAX: '1000' });
    db = app.get(DataSource);
  }, 60000);
  beforeEach(async () => {
    u.ana = await createTestUser(db, IDS.ana, ['TUTOR_DOCENTE']);
    u.beto = await createTestUser(db, IDS.beto, ['TUTOR_DOCENTE']);
    u.soporte = await createTestUser(db, IDS.soporte, ['SOPORTE_TI']);
    u.jefa = await createTestUser(db, IDS.jefa, [], { superUser: true });
  });
  afterAll(async () => {
    if (db?.isInitialized) await deleteTestUsers(db, Object.values(IDS));
    if (app) await app.close();
  });

  describe('registrar', () => {
    it('devuelve la credencial una vez y vence a los 30 días de la clave', async () => {
      const { token, credencial, vence } = await nuevo(u.ana);
      expect(credencial.length).toBeGreaterThan(90);
      const [{ login: desde }] = await db.query(
        `SELECT timestamp_login AS login FROM seguridad.sesion WHERE id_persona = $1`,
        [IDS.ana],
      );
      expect(new Date(vence).getTime() - new Date(desde).getTime()).toBe(30 * 86400000);
      const lista = await get('auth/privateAuth/equipos', token);
      expect(lista.body.data).toEqual([
        {
          id: expect.any(String),
          nombre: 'iPhone de prueba',
          creado: expect.any(String),
          ultimo_uso: null,
          vence,
          este_equipo: true,
        },
      ]);
    });

    it('exige haber escrito la clave hace menos de diez minutos', async () => {
      const { token } = await login(u.ana);
      await db.query(
        `UPDATE seguridad.sesion SET timestamp_login = now() - interval '11 minutes' WHERE id_persona = $1`,
        [IDS.ana],
      );
      expect(await registrar(token)).toMatchObject({ status: 403, body: { error: { code: 'CLAVE_RECIENTE' } } });
      expect(await equipos(IDS.ana)).toHaveLength(0);
    });

    it('una sesión abierta con el rostro no registra otro equipo', async () => {
      const { sessionToken } = await pasar((await nuevo(u.ana)).credencial);
      expect(await registrar(sessionToken)).toMatchObject({ status: 403, body: { error: { code: 'CLAVE_RECIENTE' } } });
    });

    it('con una clave temporal sin cambiar no se puede', async () => {
      await db.query(`UPDATE persona.persona_usuario SET debe_cambiar_contrasena = true WHERE id_persona = $1`, [
        IDS.ana,
      ]);
      expect(await registrar((await login(u.ana)).token)).toMatchObject({
        status: 403,
        body: { error: { code: 'CAMBIO_CLAVE_OBLIGATORIO' } },
      });
    });

    it('el mismo equipo no aparece dos veces, y el nombre es obligatorio', async () => {
      const a = await nuevo(u.ana);
      const otra = await login(u.ana, { device_token: a.equipo });
      expect((await registrar(otra.token, 'El mismo')).status).toBe(201);
      expect((await get('auth/privateAuth/equipos', otra.token)).body.data).toMatchObject([{ nombre: 'El mismo' }]);
      expect(await entrar(a.credencial)).toMatchObject(NO_VALIDO);
      for (const nombre of ['', '   ', 'x'.repeat(81)]) expect((await registrar(otra.token, nombre)).status).toBe(400);
    });

    it('con más de diez se olvida el que lleva más tiempo sin usarse', async () => {
      const primero = await nuevo(u.ana);
      const segundo = await nuevo(u.ana);
      await pasar(primero.credencial);
      for (let i = 0; i < 9; i += 1) await nuevo(u.ana);
      expect((await equipos(IDS.ana)).filter((e) => !e.revocado)).toHaveLength(10);
      expect(await entrar(segundo.credencial)).toMatchObject(NO_VALIDO);
    });
  });

  describe('entrar', () => {
    it('responde como el ingreso con clave, con cookie y una credencial nueva', async () => {
      const a = await nuevo(u.ana);
      const conClave = await http()
        .post('/api/auth/publicAuth/login')
        .send({ nombre_usuario: u.ana.username, password: u.ana.password });
      const r = await entrar(a.credencial);
      expect(r.status).toBe(201);
      expect(r.headers['set-cookie'][0]).toMatch(/HttpOnly/);
      expect(r.headers['cache-control']).toBe('no-store');
      const claves = (data: object) =>
        Object.keys(data)
          .filter((c) => c !== 'deviceToken' && c !== 'credencial')
          .sort();
      expect(claves(r.body.data)).toEqual(claves(conClave.body.data));
      expect(r.body.data.credencial).not.toBe(a.credencial);
      expect((await get('auth/privateAuth/me', r.body.data.sessionToken)).body.data.user.id_persona).toBe(
        String(IDS.ana),
      );
      expect((await get('auth/privateAuth/menu', r.body.data.sessionToken)).status).toBe(200);
    });

    it('cada uso cambia la credencial sin alargar el plazo', async () => {
      const a = await nuevo(u.ana);
      let { credencial } = a;
      for (let i = 0; i < 4; i += 1) ({ credencial } = await pasar(credencial));
      const [{ vence }] = await equipos(IDS.ana);
      expect((vence as Date).toISOString()).toBe(a.vence);
      await db.query(
        `UPDATE seguridad.equipo_confianza SET vence = now() - interval '1 second' WHERE id_persona = $1`,
        [IDS.ana],
      );
      expect(await entrar(credencial)).toMatchObject(NO_VALIDO);
    });

    it('si la respuesta se perdió, la anterior vale dos minutos', async () => {
      const a = await nuevo(u.ana);
      const perdida = await pasar(a.credencial);
      const repetida = await pasar(a.credencial);
      expect(repetida.credencial).not.toBe(perdida.credencial);
      const [{ plazo }] = await db.query(
        `SELECT extract(epoch FROM anterior_hasta - clock_timestamp())::int AS plazo FROM seguridad.equipo_confianza WHERE id_persona = $1`,
        [IDS.ana],
      );
      expect(plazo).toBeGreaterThan(110);
      expect(plazo).toBeLessThanOrEqual(120);
      await pasanMinutos(IDS.ana);
      await pasar(perdida.credencial);
    });

    it('usar la anterior después revoca el equipo y cierra lo que tenía abierto', async () => {
      const a = await nuevo(u.ana);
      const b = await pasar(a.credencial);
      await pasanMinutos(IDS.ana);
      expect(await entrar(a.credencial)).toMatchObject(NO_VALIDO);
      expect(await entrar(b.credencial)).toMatchObject(NO_VALIDO);
      expect((await get('auth/privateAuth/me', b.sessionToken)).status).toBe(401);
      expect(await equipos(IDS.ana)).toMatchObject([{ motivo: 'CREDENCIAL_REPETIDA' }]);
    });

    it('una de hace varios usos también lo revoca', async () => {
      const a = await nuevo(u.ana);
      const b = await pasar(a.credencial);
      const c = await pasar(b.credencial);
      expect(await entrar(a.credencial)).toMatchObject(NO_VALIDO);
      expect(await entrar(c.credencial)).toMatchObject(NO_VALIDO);
    });

    it('dos usos a la vez entran los dos, y cualquiera de las respuestas sirve después', async () => {
      const a = await nuevo(u.ana);
      const respuestas = await Promise.all([pasar(a.credencial), pasar(a.credencial), pasar(a.credencial)]);
      expect(new Set(respuestas.map((r) => r.credencial)).size).toBe(3);
      await pasanMinutos(IDS.ana);
      const sigue = await pasar(respuestas[0].credencial);
      // Las otras dos dejaron de valer al usarse una.
      expect(await entrar(respuestas[1].credencial)).toMatchObject(NO_VALIDO);
      expect(await entrar(sigue.credencial)).toMatchObject(NO_VALIDO);
    });

    it('repetirla muchas veces no da respuestas sin fin', async () => {
      const a = await nuevo(u.ana);
      const estados = [];
      for (let i = 0; i < 7; i += 1) estados.push((await entrar(a.credencial)).status);
      expect(estados).toEqual([201, 201, 201, 201, 201, 401, 401]);
      expect((await equipos(IDS.ana))[0].revocado).toBeNull();
    });

    it('el error es el mismo para todo lo que no sirve', async () => {
      const a = await nuevo(u.ana);
      const cambiada = `${a.credencial.slice(0, -4)}AAAA`;
      const cuerpos = [];
      for (const credencial of ['', 'x', `${'a'.repeat(32)}.${'b'.repeat(64)}`, cambiada, a.credencial]) {
        const r = await entrar(credencial);
        expect(r).toMatchObject(NO_VALIDO);
        cuerpos.push(r.body.message);
      }
      expect(new Set(cuerpos).size).toBe(1);
    });

    it('un fallo queda en la auditoría sin la credencial', async () => {
      const a = await nuevo(u.ana);
      const b = await pasar(a.credencial);
      await pasanMinutos(IDS.ana);
      await entrar(a.credencial);
      const rastro = await db.query(
        `SELECT a::text AS fila FROM seguridad.auditoria a ORDER BY id_auditoria DESC LIMIT 60`,
      );
      const texto = rastro.map(({ fila }: { fila: string }) => fila).join('\n');
      expect(texto).toContain('INGRESO_FALLIDO');
      expect(texto).toContain('CREDENCIAL_REPETIDA');
      const guardado = JSON.stringify(await equipos(IDS.ana));
      const huellas = (await equipos(IDS.ana)).flatMap((e) => [
        e.selector_hash,
        e.equipo_hash,
        ...(e.actual_hash as string[]),
      ]);
      for (const credencial of [a.credencial, b.credencial]) {
        for (const parte of [credencial, ...credencial.split('.')]) {
          expect(guardado).not.toContain(parte);
          expect(texto).not.toContain(parte);
        }
      }
      for (const huella of huellas.slice(0, 1)) expect(texto).not.toContain(huella);
    });
  });

  describe('revocar', () => {
    const vigentes = async (persona: number) => (await equipos(persona)).filter((e) => !e.revocado).length;

    it('cerrar sesión no quita el equipo', async () => {
      const a = await nuevo(u.ana);
      await post('auth/privateAuth/logout', a.token);
      await pasar(a.credencial);
    });

    it('cambiar la propia clave quita todos, también el de la sesión que sigue', async () => {
      const a = await nuevo(u.ana);
      const b = await nuevo(u.ana);
      const cambio = await post('auth/privateAuth/change-password', a.token, {
        current_password: u.ana.password,
        new_password: `Prueba-${randomBytes(12).toString('base64url')}`,
      });
      expect(cambio.status).toBe(201);
      expect((await get('auth/privateAuth/me', a.token)).status).toBe(200);
      for (const { credencial } of [a, b]) expect(await entrar(credencial)).toMatchObject(NO_VALIDO);
      expect(await equipos(IDS.ana)).toMatchObject([{ motivo: 'CAMBIO_CLAVE' }, { motivo: 'CAMBIO_CLAVE' }]);
    });

    it('una clave temporal o desactivar la cuenta también, y reactivarla no los devuelve', async () => {
      const [a, b] = [await nuevo(u.ana), await nuevo(u.beto)];
      const jefa = (await login(u.jefa)).token;
      expect((await post(`auth/usuarios/${IDS.ana}/clave-temporal`, jefa)).status).toBe(201);
      await db.query(`UPDATE persona.persona_usuario SET estado_registro = 'Inactivo' WHERE id_persona = $1`, [
        IDS.beto,
      ]);
      await db.query(`UPDATE persona.persona_usuario SET estado_registro = 'Activo' WHERE id_persona = $1`, [IDS.beto]);
      for (const { credencial } of [a, b]) expect(await entrar(credencial)).toMatchObject(NO_VALIDO);
      expect(await equipos(IDS.beto)).toMatchObject([{ motivo: 'USUARIO_INACTIVO' }]);
    });

    it('guardar la misma clave con otro algoritmo no los toca', async () => {
      const a = await nuevo(u.ana);
      await db.transaction(async (m) => {
        await m.query(`SELECT set_config('cpa.conservar_sesion', 'todas', true)`);
        await m.query(
          `UPDATE persona.persona_usuario SET contrasena_hash = contrasena_hash || 'x' WHERE id_persona = $1`,
          [IDS.ana],
        );
      });
      await pasar(a.credencial);
    });

    it('si la clave cambia a la vez que se entra, no queda ninguna sesión ni equipo', async () => {
      for (let i = 0; i < 6; i += 1) {
        const a = await nuevo(u.ana);
        await Promise.all([
          entrar(a.credencial),
          db.query(
            `UPDATE persona.persona_usuario SET contrasena_hash = contrasena_hash || ' ' WHERE id_persona = $1`,
            [IDS.ana],
          ),
        ]);
        expect(await vigentes(IDS.ana)).toBe(0);
        const [{ abiertas }] = await db.query(
          `SELECT count(*)::int AS abiertas FROM seguridad.sesion WHERE id_persona = $1 AND esta_activa`,
          [IDS.ana],
        );
        expect(abiertas).toBe(0);
        u.ana = await createTestUser(db, IDS.ana, ['TUTOR_DOCENTE']);
      }
    });

    it('quitar un equipo a la vez que se cambia la clave, se registra o se entra: nadie falla por el orden', async () => {
      const raros: string[] = [];
      // Desde otra cuenta: así quitar cierra también la sesión que está registrando.
      const jefa = (await login(u.jefa)).token;
      const [antes] = await db.query(
        `SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()`,
      );
      for (let i = 0; i < 60; i += 1) {
        const a = await nuevo(u.ana);
        const [{ id_equipo: id }] = (await equipos(IDS.ana)).filter(({ revocado }) => !revocado).slice(-1);
        const respuestas = await Promise.all([
          post(`auth/privateAuth/equipos/${String(id)}/quitar`, jefa),
          registrar(a.token),
          entrar(a.credencial),
          i % 2
            ? db.query(
                `UPDATE persona.persona_usuario SET contrasena_hash = contrasena_hash || ' ' WHERE id_persona = $1`,
                [IDS.ana],
              )
            : registrar(a.token),
        ]).catch((error: Error) => [{ status: 500, body: { error: { code: error.message } } }]);
        for (const r of respuestas as Array<{ status?: number; body?: { error?: { code?: string } } }>) {
          if (r.status && (r.status >= 500 || r.body?.error?.code === 'REINTENTAR')) {
            raros.push(`${i}: ${r.status} ${r.body?.error?.code}`);
          }
        }
        if (i % 2) u.ana = await createTestUser(db, IDS.ana, ['TUTOR_DOCENTE']);
      }
      expect(raros).toEqual([]);
      await new Promise((seguir) => setTimeout(seguir, 1500));
      const [despues] = await db.query(
        `SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()`,
      );
      expect(despues.n).toBe(antes.n);
    }, 180000);

    it('se puede quitar el equipo de una cuenta desactivada', async () => {
      await nuevo(u.ana);
      const [{ id_equipo: id }] = await equipos(IDS.ana);
      // Desactivar ya los revoca: se deja uno vivo a propósito para llegar a quitarlo.
      await db.query(`UPDATE persona.persona_usuario SET estado_registro = 'Inactivo' WHERE id_persona = $1`, [
        IDS.ana,
      ]);
      await db.query(`UPDATE seguridad.equipo_confianza SET revocado = NULL, motivo = NULL WHERE id_equipo = $1`, [id]);
      const jefa = (await login(u.jefa)).token;
      expect((await post(`auth/privateAuth/equipos/${String(id)}/quitar`, jefa)).status).toBe(200);
      expect((await equipos(IDS.ana)).slice(-1)).toMatchObject([{ motivo: 'QUITADO' }]);
    });

    it('cada quien quita el suyo: cierra lo de ese equipo y no la sesión propia', async () => {
      const telefono = await nuevo(u.ana);
      const enTelefono = await pasar(telefono.credencial);
      const { token } = await login(u.ana);
      const [{ id }] = (await get('auth/privateAuth/equipos', token)).body.data;
      expect((await post(`auth/privateAuth/equipos/${id}/quitar`, token)).body.data).toEqual({ quitado: true });
      expect((await get('auth/privateAuth/me', enTelefono.sessionToken)).status).toBe(401);
      expect((await get('auth/privateAuth/me', token)).status).toBe(200);
      expect(await entrar(enTelefono.credencial)).toMatchObject(NO_VALIDO);
      expect((await post(`auth/privateAuth/equipos/${id}/quitar`, token)).status).toBe(404);
    });

    it('el de otra persona solo con permiso, y nunca el de quien está por encima', async () => {
      const [a, jefa] = [await nuevo(u.ana), await nuevo(u.jefa)];
      const id = async (persona: number) => String((await equipos(persona))[0].id_equipo);
      const quitar = async (persona: number, token: string) =>
        (await post(`auth/privateAuth/equipos/${await id(persona)}/quitar`, token)).status;
      const beto = (await login(u.beto)).token;
      expect(await quitar(IDS.ana, beto)).toBe(404);
      expect((await get(`auth/usuarios/${IDS.ana}/equipos`, beto)).status).toBe(403);
      const soporte = (await login(u.soporte)).token;
      expect(await quitar(IDS.jefa, soporte)).toBe(403);
      expect((await get(`auth/usuarios/${IDS.jefa}/equipos`, soporte)).status).toBe(403);
      await pasar(jefa.credencial);
      expect((await get(`auth/usuarios/${IDS.ana}/equipos`, jefa.token)).body.data).toMatchObject([
        { este_equipo: false },
      ]);
      expect(await quitar(IDS.ana, jefa.token)).toBe(200);
      expect(await entrar(a.credencial)).toMatchObject(NO_VALIDO);
    });
  });

  describe('avisos del iPhone', () => {
    const TOKEN = 'ab'.repeat(32);
    const avisar = (token: string) =>
      post('avisos/dispositivos', token, { canal: 'IOS', token: TOKEN, nombre: 'iPhone' });
    const registrados = () =>
      db.query(
        `SELECT id_persona::int AS persona, huella_equipo AS huella FROM servicios_educativos.aviso_dispositivo WHERE direccion = $1`,
        [TOKEN],
      );
    afterEach(() => db.query(`DELETE FROM servicios_educativos.aviso_dispositivo WHERE direccion = $1`, [TOKEN]));

    it('entrar con el rostro no los pierde ni los duplica', async () => {
      const a = await nuevo(u.ana);
      expect((await avisar(a.token)).status).toBeLessThan(300);
      const [antes] = await registrados();
      const b = await pasar(a.credencial);
      expect(await registrados()).toEqual([antes]);
      await avisar(b.sessionToken);
      expect(await registrados()).toEqual([antes]);
    });

    it('al salir desde la sesión del rostro dejan de llegar, aunque se registraran con clave', async () => {
      const a = await nuevo(u.ana);
      await avisar(a.token);
      const b = await pasar(a.credencial);
      await post('auth/privateAuth/logout', b.sessionToken);
      expect(await registrados()).toHaveLength(0);
      await avisar((await pasar(b.credencial)).sessionToken);
      expect(await registrados()).toMatchObject([{ persona: IDS.ana }]);
    });
  });
});
