import request from 'supertest';
import { INestApplication } from '@nestjs/common';
import { createHash } from 'crypto';
import { DataSource } from 'typeorm';
import { createTestApp } from './support/test-app';
import { createTestUser, deleteTestUsers, TestUser } from './support/test-users';

const IDS = { superusuario: 990301, general: 990302, limitado: 990303, tutor: 990304, legado: 990305 };

describe('Nadie entrega más acceso del que tiene', () => {
  let app: INestApplication;
  let db: DataSource;
  const users = {} as Record<keyof typeof IDS, TestUser>;

  const login = (user: TestUser) =>
    request(app.getHttpServer())
      .post('/api/auth/publicAuth/login')
      .send({ nombre_usuario: user.username, password: user.password });
  const tokenOf = async (user: TestUser) => (await login(user)).body.data.sessionToken as string;
  const send = (method: 'post' | 'patch', url: string, token: string, body: object) =>
    request(app.getHttpServer())[method](url).set('X-Session-Token', token).send(body);
  const roleId = async (code: string): Promise<string> =>
    (await db.query('SELECT id_rol FROM seguridad.rol WHERE codigo = $1', [code]))[0].id_rol;
  const permissionId = async (code: string): Promise<string> =>
    (await db.query('SELECT id_permiso FROM seguridad.permiso WHERE codigo = $1', [code]))[0].id_permiso;
  const isSuperUser = async (id: number): Promise<boolean> =>
    (await db.query('SELECT es_super_usuario FROM persona.persona_usuario WHERE id_persona = $1', [id]))[0]
      .es_super_usuario;

  beforeAll(async () => {
    app = await createTestApp({ LOGIN_RATE_LIMIT_IP_MAX: '1000' });
    db = app.get(DataSource);
  }, 60000);

  beforeEach(async () => {
    users.superusuario = await createTestUser(db, IDS.superusuario, [], { superUser: true });
    users.general = await createTestUser(db, IDS.general, ['ADMIN_GENERAL']);
    users.limitado = await createTestUser(db, IDS.limitado);
    users.tutor = await createTestUser(db, IDS.tutor, ['TUTOR_DOCENTE']);
    await db.query(
      `INSERT INTO seguridad.usuario_permiso (id_persona, id_permiso, permitido)
       SELECT $1, id_permiso, true FROM seguridad.permiso
        WHERE codigo IN ('SISTEMA.USUARIOS.ASIGNAR_ROL', 'SISTEMA.PERMISOS.GESTIONAR', 'SISTEMA.ROLES.GESTIONAR',
                         'PERSONAS.USUARIO.REGISTRAR')`,
      [IDS.limitado],
    );
  });

  afterAll(async () => {
    if (db?.isInitialized) await deleteTestUsers(db, Object.values(IDS));
    if (app) await app.close();
  });

  it.each([true, 'true', 't', 'yes', 1])('un administrador no otorga la marca de superusuario (%p)', async (value) => {
    const token = await tokenOf(users.general);
    const item = { id_persona: IDS.tutor, es_super_usuario: value };
    const attempts = [
      await send('patch', `/api/personas/usuario/${IDS.general}`, token, { es_super_usuario: value }),
      await send('patch', '/api/personas/usuario/batch', token, { items: [item] }),
      await send('post', '/api/personas/usuario/batch/process', token, { mode: 'update', items: [item] }),
    ];
    expect(attempts.map(({ status }) => status)).toEqual([403, 403, 403]);
    expect(await isSuperUser(IDS.general)).toBe(false);
    expect(await isSuperUser(IDS.tutor)).toBe(false);
  });

  it('un administrador no crea superusuarios ni toca la cuenta de uno; un superusuario sí', async () => {
    const [general, superusuario] = [await tokenOf(users.general), await tokenOf(users.superusuario)];
    const body = {
      persona: { nombres: 'Alta' },
      usuario: { nombre_usuario: 'prueba.super', password: 'Clave-de-alta-123', es_super_usuario: true },
    };
    expect((await send('post', '/api/personas/usuario/registrar', general, body)).status).toBe(403);
    for (const change of [{ estado_registro: 'Inactivo' }, { nombre_usuario: 'otro.nombre' }]) {
      const response = await send('patch', `/api/personas/usuario/${IDS.superusuario}`, general, change);
      expect(response.status).toBe(403);
    }
    const created = await send('post', '/api/personas/usuario/registrar', superusuario, body);
    expect(created.status).toBe(201);
    await deleteTestUsers(db, [Number(created.body.data.usuario.id_persona)]);
  });

  it('el trabajo normal de administración sigue igual', async () => {
    const token = await tokenOf(users.general);
    const url = `/api/personas/usuario/${IDS.tutor}`;
    expect((await send('patch', url, token, { es_super_usuario: false, tipo_usuario: 'OTRO' })).status).toBe(200);
    expect((await send('patch', url, token, { estado_registro: 'Inactivo' })).status).toBe(200);
    for (const code of ['CONTADOR_GENERAL', 'CAJERO', 'DIRECTOR_ACADEMICO', 'ADMIN_GENERAL']) {
      const assignment = { id_persona: IDS.tutor, id_rol: await roleId(code) };
      expect((await send('post', '/api/seguridad/usuario-rol', token, assignment)).status).toBe(201);
    }
  });

  it('quien solo asigna roles o permisos no puede darse los que no tiene', async () => {
    const token = await tokenOf(users.limitado);
    const role = await roleId('CONTADOR');
    const permission = await permissionId('CONTABILIDAD.CUENTA.READ');
    const own = await permissionId('SISTEMA.ROLES.GESTIONAR');
    const persona = { nombres: 'Alta' };
    const usuario = { nombre_usuario: 'prueba.rol', password: 'Clave-de-alta-123' };
    const attempts = [
      await send('post', '/api/seguridad/usuario-rol', token, { id_persona: IDS.limitado, id_rol: role }),
      await send('post', '/api/seguridad/usuario-permiso', token, { id_persona: IDS.limitado, id_permiso: permission }),
      await send('post', '/api/seguridad/rol-permiso', token, { id_rol: role, id_permiso: permission }),
      await send('patch', `/api/seguridad/rol/${role}`, token, { estado_registro: 'Activo' }),
      await send('patch', `/api/seguridad/permiso/${own}`, token, { codigo: 'OTRO.CODIGO' }),
      await send('post', '/api/personas/usuario/registrar', token, { persona, usuario, roles: ['CONTADOR'] }),
    ];
    expect(attempts.map(({ status }) => status)).toEqual([403, 403, 403, 403, 403, 403]);
    const created = await db.query(`SELECT 1 FROM persona.persona_usuario WHERE nombre_usuario = 'prueba.rol'`);
    expect(created).toHaveLength(0);
    const granted = { id_persona: IDS.tutor, id_permiso: own };
    expect((await send('post', '/api/seguridad/usuario-permiso', token, granted)).status).toBe(201);
  });

  it('escribir el identificador de otra forma no evita la comprobación', async () => {
    const token = await tokenOf(users.general);
    const role = Number(await roleId('SUPER_ADMIN'));
    const missing = Number(await permissionId('SISTEMA.TOKEN_ACCION.REVOCAR'));
    const own = Number(await permissionId('SISTEMA.ROLES.GESTIONAR'));
    const forms = (id: number) => [`+${id}`, `0x${id.toString(16)}`, String(id).padStart(22, '0')];
    const statuses: number[] = [];
    const attempt = async (method: 'post' | 'patch', url: string, body: object) =>
      statuses.push((await send(method, url, token, body)).status);

    for (const id_rol of forms(role)) {
      const item = { id_persona: IDS.general, id_rol };
      await attempt('post', '/api/seguridad/usuario-rol', item);
      await attempt('post', '/api/seguridad/usuario-rol/batch', { items: [item] });
      await attempt('post', '/api/seguridad/usuario-rol/batch/process', { mode: 'create', items: [item] });
      await attempt('patch', `/api/seguridad/rol/${encodeURIComponent(id_rol)}`, { descripcion: 'Otra' });
    }
    for (const id_permiso of forms(missing)) {
      await attempt('post', '/api/seguridad/usuario-permiso', { id_persona: IDS.general, id_permiso });
      await attempt('post', '/api/seguridad/rol-permiso', { id_rol: await roleId('ADMIN_GENERAL'), id_permiso });
    }
    for (const id of forms(own))
      await attempt('patch', `/api/seguridad/permiso/${encodeURIComponent(id)}`, { codigo: 'OTRO.CODIGO' });
    for (const id of forms(IDS.superusuario)) {
      await attempt('patch', `/api/personas/usuario/${encodeURIComponent(id)}`, { tipo_usuario: 'OTRO' });
      await attempt('patch', '/api/personas/usuario/batch', { items: [{ id_persona: id, tipo_usuario: 'OTRO' }] });
    }
    expect(statuses).toEqual(statuses.map(() => 400));
  });

  it('varios ingresos simultáneos con un hash antiguo entran todos', async () => {
    const legacy = await createTestUser(db, IDS.legado);
    await db.query('UPDATE persona.persona_usuario SET contrasena_hash = $2 WHERE id_persona = $1', [
      IDS.legado,
      createHash('sha256').update(legacy.password).digest('hex'),
    ]);
    const statuses = await Promise.all(Array.from({ length: 5 }, () => login(legacy).then(({ status }) => status)));
    expect(statuses).toEqual([201, 201, 201, 201, 201]);
  });

  it('el correo de otra persona no estorba el ingreso por nombre de usuario', async () => {
    const repetir = () =>
      db.query('UPDATE persona.persona SET email = $2 WHERE id_persona = $1', [IDS.superusuario, users.tutor.username]);
    await expect(repetir()).rejects.toMatchObject({ code: '23505' });
    // Un repetido anterior a la migración 053 sigue ahí: el ingreso tiene que resolverlo igual.
    await db.query('ALTER TABLE persona.persona DISABLE TRIGGER trg_identidad_de_acceso_unica');
    await repetir();
    await db.query('ALTER TABLE persona.persona ENABLE TRIGGER trg_identidad_de_acceso_unica');
    expect((await login(users.tutor)).body.data.user.id_persona).toBe(users.tutor.id);
  });

  it('un identificador con formato imposible responde 400', async () => {
    const token = await tokenOf(users.general);
    for (const url of ['usuario/abc', `usuario/${'9'.repeat(25)}`, 'persona?id_persona=abc']) {
      const response = await request(app.getHttpServer()).get(`/api/personas/${url}`).set('X-Session-Token', token);
      expect(response.status).toBe(400);
    }
  });
});
