import request from 'supertest';
import { INestApplication } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { createTestApp, TEST_ORIGIN } from './support/test-app';
import { createTestUser, deleteTestUsers, TestUser } from './support/test-users';

const REPORT =
  '/api/reporteria/contabilidad/powerbi-movimientos?desde=2026-05-01&hasta=2026-05-31&fechaCorte=2026-05-31';
const IDS = {
  admin: 990101,
  tutor: 990102,
  contador: 990103,
  auditor: 990104,
  general: 990105,
  sinRol: 990106,
  soporte: 990107,
};

describe('Acceso: permisos, sesiones y claves', () => {
  let app: INestApplication;
  let db: DataSource;
  const users = {} as Record<keyof typeof IDS, TestUser>;

  const http = () => request(app.getHttpServer());
  const login = async (user: TestUser, password = user.password) =>
    http().post('/api/auth/publicAuth/login').send({ nombre_usuario: user.username, password });
  const tokenOf = async (user: TestUser, password?: string): Promise<string> => {
    const response = await login(user, password);
    expect(response.status).toBe(201);
    return response.body.data.sessionToken as string;
  };
  const get = (url: string, token: string) => http().get(url).set('X-Session-Token', token);
  const send = (method: 'post' | 'patch', url: string, token: string, body: object) =>
    http()[method](url).set('X-Session-Token', token).send(body);
  const hashOf = async (id: number): Promise<string> =>
    (await db.query('SELECT contrasena_hash FROM persona.persona_usuario WHERE id_persona = $1', [id]))[0]
      .contrasena_hash;

  beforeAll(async () => {
    app = await createTestApp({ LOGIN_RATE_LIMIT_IP_MAX: '1000' });
    db = app.get(DataSource);
  }, 60000);

  beforeEach(async () => {
    users.admin = await createTestUser(db, IDS.admin, [], { superUser: true });
    users.tutor = await createTestUser(db, IDS.tutor, ['TUTOR_DOCENTE']);
    users.contador = await createTestUser(db, IDS.contador, ['CONTADOR']);
    users.auditor = await createTestUser(db, IDS.auditor, ['AUDITOR_LECTURA']);
    users.general = await createTestUser(db, IDS.general, ['ADMIN_GENERAL']);
    users.sinRol = await createTestUser(db, IDS.sinRol);
    users.soporte = await createTestUser(db, IDS.soporte, ['SOPORTE_TI']);
  });

  afterAll(async () => {
    if (db?.isInitialized) await deleteTestUsers(db, Object.values(IDS));
    if (app) await app.close();
  });

  describe('permisos', () => {
    it('la exportación contable exige permiso y conserva a quien ya lee el libro diario', async () => {
      expect((await get(REPORT, await tokenOf(users.tutor))).status).toBe(403);
      expect((await get(REPORT, await tokenOf(users.sinRol))).status).toBe(403);
      expect((await get(REPORT, await tokenOf(users.contador))).status).toBe(200);
      expect((await get(REPORT, await tokenOf(users.auditor))).status).toBe(200);
      expect((await http().get(REPORT)).status).toBe(401);
    });

    it('niega un recurso que no está registrado, aunque la ruta exista', async () => {
      expect((await get('/api/personas/recurso-inventado', await tokenOf(users.general))).status).toBe(403);
    });

    it('la propia cuenta sigue disponible sin ningún rol', async () => {
      expect((await get('/api/auth/privateAuth/me', await tokenOf(users.sinRol))).status).toBe(200);
    });

    it('importar en modo actualizar exige el permiso de editar', async () => {
      await db.query(
        `INSERT INTO seguridad.usuario_permiso (id_persona, id_permiso, permitido)
         SELECT $1, id_permiso, true FROM seguridad.permiso WHERE codigo = 'PERSONAS.UNIDAD_EDUCATIVA.CREATE'`,
        [IDS.sinRol],
      );
      const token = await tokenOf(users.sinRol);
      const url = '/api/personas/unidad-educativa/batch/process';
      const items = [{ id_unidad_educativa: 999999999, nombre: 'No debe existir' }];
      expect((await send('post', url, token, { mode: 'update', items })).status).toBe(403);
      expect((await send('post', url, token, { mode: 'upsert', items })).status).toBe(403);
    });
  });

  describe('sesiones', () => {
    it.each(['Inactivo', 'Eliminado'])(
      'un usuario %s pierde el acceso en la siguiente petición y no vuelve a entrar',
      async (estado) => {
        const [adminToken, token] = [await tokenOf(users.admin), await tokenOf(users.contador)];
        expect((await get('/api/contabilidad/cuenta', token)).status).toBe(200);

        const change = await send('patch', `/api/personas/usuario/${IDS.contador}`, adminToken, {
          estado_registro: estado,
        });
        expect(change.status).toBe(200);

        expect((await get('/api/contabilidad/cuenta', token)).status).toBe(401);
        expect((await login(users.contador)).status).toBe(401);
        const open = await db.query('SELECT 1 FROM seguridad.sesion WHERE id_persona = $1 AND esta_activa', [
          IDS.contador,
        ]);
        expect(open).toHaveLength(0);

        // Reactivar no revive las sesiones anteriores.
        await send('patch', `/api/personas/usuario/${IDS.contador}`, adminToken, { estado_registro: 'Activo' });
        expect((await get('/api/contabilidad/cuenta', token)).status).toBe(401);
        expect((await login(users.contador)).status).toBe(201);
      },
    );

    it('un cambio de clave hecho con SQL directo también cierra las sesiones', async () => {
      const token = await tokenOf(users.contador);
      await db.query(`UPDATE persona.persona_usuario SET contrasena_hash = 'otro' WHERE id_persona = $1`, [
        IDS.contador,
      ]);
      expect((await get('/api/auth/privateAuth/me', token)).status).toBe(401);
    });

    it('quitar la marca de superusuario vale en la siguiente petición', async () => {
      const token = await tokenOf(users.admin);
      expect((await get('/api/seguridad/rol', token)).status).toBe(200);
      await db.query('UPDATE persona.persona_usuario SET es_super_usuario = false WHERE id_persona = $1', [IDS.admin]);
      expect((await get('/api/seguridad/rol', token)).status).toBe(403);
    });

    it('un login en curso no sobrevive a un cambio de clave simultáneo', async () => {
      const blocker = db.createQueryRunner();
      await blocker.connect();
      await blocker.startTransaction();
      await blocker.query(`UPDATE persona.persona_usuario SET contrasena_hash = 'otro' WHERE id_persona = $1`, [
        IDS.contador,
      ]);
      const pending = login(users.contador).then((response) => response.status);
      await new Promise((resolve) => setTimeout(resolve, 600));
      await blocker.commitTransaction();
      await blocker.release();
      expect(await pending).toBe(401);
      expect(await db.query('SELECT 1 FROM seguridad.sesion WHERE id_persona = $1', [IDS.contador])).toHaveLength(0);
    });
  });

  describe('hashes de clave', () => {
    it('no salen por ningún listado, detalle, edición, filtro ni login', async () => {
      const token = await tokenOf(users.admin);
      const hash = await hashOf(IDS.contador);
      const responses = [
        await login(users.contador),
        await get('/api/personas/usuario?limit=100', token),
        await get('/api/personas/usuario?limit=100&dataShape=legacy', token),
        await get('/api/personas/usuario?orderBy=contrasena_hash&orderDir=ASC', token),
        await get(`/api/personas/usuario/${IDS.contador}`, token),
        await send('patch', `/api/personas/usuario/${IDS.contador}`, token, { tipo_usuario: 'PRUEBA' }),
      ];
      for (const response of responses) {
        expect(response.status).toBeLessThan(300);
        expect(response.text).not.toMatch(/contrasena_hash|sessionTokenHash|deviceTokenHash|scrypt\$/);
        expect(response.text).not.toContain(hash);
      }
      const items = [{ id_persona: IDS.contador, contrasena_hash: 'x' }];
      const validation = await send('post', '/api/personas/usuario/batch/validate', token, { mode: 'update', items });
      expect(validation.body.data.columns).not.toContain('contrasena_hash');
      expect(validation.body.data.requiredColumns).not.toContain('contrasena_hash');

      // Filtrar por el hash permitiría confirmarlo: la columna no existe para el CRUD.
      const filtered = await get(`/api/personas/usuario?contrasena_hash=${encodeURIComponent(hash)}&limit=100`, token);
      const unfiltered = await get('/api/personas/usuario?limit=100', token);
      expect(filtered.body.total).toBe(unfiltered.body.total);
    });

    it.each(['patch', 'batch', 'import'])('no se aceptan por %s', async (path) => {
      const token = await tokenOf(users.general);
      const before = await hashOf(IDS.contador);
      const item = { id_persona: IDS.contador, contrasena_hash: 'a'.repeat(64) };
      const response =
        path === 'patch'
          ? await send('patch', `/api/personas/usuario/${IDS.contador}`, token, item)
          : path === 'batch'
            ? await send('patch', '/api/personas/usuario/batch', token, { items: [item] })
            : await send('post', '/api/personas/usuario/batch/process', token, { mode: 'update', items: [item] });
      expect(response.status).toBe(400);
      expect(await hashOf(IDS.contador)).toBe(before);
    });

    it('el alta de usuario guarda scrypt, no lo devuelve y exige una clave aceptable', async () => {
      const token = await tokenOf(users.admin);
      const body = (password: string) => ({
        persona: { nombres: 'Alta', apellidos: 'Sintética' },
        usuario: { nombre_usuario: 'prueba.alta', password },
      });
      expect((await send('post', '/api/personas/usuario/registrar', token, body('corta'))).status).toBe(400);
      const created = await send('post', '/api/personas/usuario/registrar', token, body('Clave-de-alta-123'));
      expect(created.status).toBe(201);
      expect(created.text).not.toMatch(/contrasena_hash|scrypt/);
      const id = Number(created.body.data.usuario.id_persona);
      expect(await hashOf(id)).toMatch(/^scrypt\$/);
      await deleteTestUsers(db, [id]);
    });

    it('un duplicado no devuelve los valores guardados', async () => {
      const token = await tokenOf(users.admin);
      const response = await send('patch', `/api/personas/usuario/${IDS.tutor}`, token, {
        nombre_usuario: users.contador.username,
      });
      expect(response.status).toBe(409);
      expect(response.text).not.toContain(users.contador.username);
    });
  });

  describe('cambio de la clave propia', () => {
    const url = '/api/auth/privateAuth/change-password';
    const newPassword = 'Clave-nueva-segura-1';

    it('exige la actual, conserva esta sesión y cierra las demás', async () => {
      const [current, other] = [await tokenOf(users.tutor), await tokenOf(users.tutor)];
      const wrong = await send('post', url, current, { current_password: 'incorrecta', new_password: newPassword });
      expect([wrong.status, wrong.body.error.code, wrong.body.error.field]).toEqual([
        400,
        'CLAVE_ACTUAL_INCORRECTA',
        'current_password',
      ]);

      const changed = await send('post', url, current, {
        current_password: users.tutor.password,
        new_password: newPassword,
      });
      expect(changed.status).toBe(201);
      expect((await get('/api/auth/privateAuth/me', current)).status).toBe(200);
      expect((await get('/api/auth/privateAuth/me', other)).status).toBe(401);
      expect((await login(users.tutor)).status).toBe(401);
      expect((await login(users.tutor, newPassword)).status).toBe(201);
    });

    it.each([
      ['corta', 'abc123'],
      ['repetitiva', 'aaaaaaaaaaaaaa'],
      ['con el nombre de usuario', `x-prueba.${IDS.tutor}-x`],
    ])('rechaza una clave %s', async (_case, candidate) => {
      const token = await tokenOf(users.tutor);
      const response = await send('post', url, token, {
        current_password: users.tutor.password,
        new_password: candidate,
      });
      expect(response.status).toBe(400);
      expect((await login(users.tutor)).status).toBe(201);
    });

    it('rechaza repetir la misma clave', async () => {
      const token = await tokenOf(users.tutor);
      const body = { current_password: users.tutor.password, new_password: users.tutor.password };
      const repetida = await send('post', url, token, body);
      expect([repetida.status, repetida.body.error.field]).toEqual([400, 'new_password']);
    });

    it('limita los intentos con la clave actual equivocada', async () => {
      const token = await tokenOf(users.auditor);
      const body = { current_password: 'incorrecta', new_password: newPassword };
      const statuses = await Promise.all(
        Array.from({ length: 8 }, () => send('post', url, token, body).then((r) => r.status)),
      );
      expect(statuses.filter((status) => status === 400)).toHaveLength(5);
      expect(statuses.filter((status) => status === 429)).toHaveLength(3);
    });

    it('dos cambios simultáneos: solo uno gana', async () => {
      const token = await tokenOf(users.general);
      const statuses = await Promise.all(
        ['Clave-paralela-uno', 'Clave-paralela-dos'].map((candidate) =>
          send('post', url, token, { current_password: users.general.password, new_password: candidate }).then(
            (r) => r.status,
          ),
        ),
      );
      expect(statuses.sort()).not.toEqual([201, 201]);
      expect(statuses).toContain(201);
    });
  });

  describe('clave temporal', () => {
    const urlFor = (id: number) => `/api/auth/usuarios/${id}/clave-temporal`;

    it('cierra las sesiones y obliga a cambiarla antes de usar el sistema', async () => {
      const [adminToken, oldToken] = [await tokenOf(users.admin), await tokenOf(users.contador)];
      const assigned = await send('post', urlFor(IDS.contador), adminToken, {});
      expect(assigned.status).toBe(201);
      const temporary = assigned.body.data.clave_temporal as string;
      expect((await get('/api/auth/privateAuth/me', oldToken)).status).toBe(401);
      expect((await login(users.contador)).status).toBe(401);

      const session = await login(users.contador, temporary);
      expect(session.body.data.user.debe_cambiar_contrasena).toBe(true);
      const token = session.body.data.sessionToken as string;
      const blocked = await get('/api/contabilidad/cuenta', token);
      expect(blocked.status).toBe(403);
      expect(blocked.body.code).toBe('CAMBIO_CLAVE_OBLIGATORIO');
      expect((await get('/api/auth/privateAuth/me', token)).status).toBe(200);

      const body = { current_password: temporary, new_password: 'Clave-definitiva-9' };
      expect((await send('post', '/api/auth/privateAuth/change-password', token, body)).status).toBe(201);
      expect((await get('/api/contabilidad/cuenta', token)).status).toBe(200);
    });

    it('la obligación alcanza también a un superusuario', async () => {
      await db.query('UPDATE persona.persona_usuario SET debe_cambiar_contrasena = true WHERE id_persona = $1', [
        IDS.admin,
      ]);
      expect((await get('/api/seguridad/rol', await tokenOf(users.admin))).status).toBe(403);
    });

    it('nadie la asigna a quien tiene más permisos, a sí mismo ni sin el permiso', async () => {
      const support = await tokenOf(users.soporte);
      expect((await send('post', urlFor(IDS.admin), support, {})).status).toBe(403);
      expect((await send('post', urlFor(IDS.general), support, {})).status).toBe(403);
      expect((await send('post', urlFor(IDS.soporte), support, {})).status).toBe(400);
      expect((await send('post', urlFor(IDS.sinRol), support, {})).status).toBe(201);
      expect((await send('post', urlFor(IDS.sinRol), await tokenOf(users.contador), {})).status).toBe(403);
      expect((await send('post', '/api/auth/usuarios/abc/clave-temporal', support, {})).status).toBe(400);
    });
  });

  it('la recuperación pública por código está cerrada', async () => {
    const response = await http()
      .post('/api/auth/publicAuth/request-new-password-token')
      .send({ email: `${users.tutor.username}@example.invalid` });
    expect(response.status).toBe(403);
    expect(
      await db.query('SELECT 1 FROM seguridad.usuario_token_accion WHERE id_persona = $1', [IDS.tutor]),
    ).toHaveLength(0);
  });

  describe('entradas inválidas y topes', () => {
    it('un número inválido en el listado responde 400', async () => {
      const token = await tokenOf(users.admin);
      for (const query of ['limit=abc', 'offset=abc', 'page=abc', 'limit=-1']) {
        expect((await get(`/api/personas/persona?${query}`, token)).status).toBe(400);
      }
    });

    it('un JSON que excede el límite responde 413 y un origen ajeno 403', async () => {
      const big = await http()
        .post('/api/auth/publicAuth/login')
        .send({ password: 'x'.repeat(1200000) });
      expect(big.status).toBe(413);
      const foreign = await http().get('/api/health').set('Origin', 'https://otro.example');
      expect(foreign.status).toBe(403);
      expect((await http().get('/api/health').set('Origin', TEST_ORIGIN)).status).toBe(200);
    });

    // Un caso por módulo que recibe archivos, para probar que el límite llega a todos.
    it.each(['personas/unidad-educativa', 'contabilidad/centro-costo', 'inventario/bien'])(
      'limita tamaño, cantidad y tipo de archivo en %s',
      async (resource) => {
        const token = await tokenOf(users.admin);
        const upload = () => http().post(`/api/${resource}/batch/validate`).set('X-Session-Token', token);
        const csv = Buffer.from('nombre\nPrueba\n');
        expect((await upload().attach('file', Buffer.alloc(5 * 1024 * 1024 + 1, 97), 'grande.csv')).status).toBe(413);
        expect((await upload().attach('file', csv, 'pagina.html')).status).toBe(400);
        expect((await upload().attach('file', csv, 'falso.xlsx')).status).toBe(400);
        expect((await upload().attach('file', csv, 'a.csv').attach('file', csv, 'b.csv')).status).toBe(400);
        expect((await upload().attach('file', csv, 'a.csv')).status).toBe(201);
      },
    );
  });
});
