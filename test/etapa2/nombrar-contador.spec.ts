import { crearPersona, unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { crearUsuario } from './personas';

jest.setTimeout(180000);

let e: Entorno;
let direccion: number;
let administracion: number;
const idRol: Record<string, number> = {};

beforeAll(async () => {
  e = await crearEntorno('nombrar_contador', { permisosReales: true });
  direccion = await crearUsuario(e, ['DIRECCION']);
  administracion = await crearUsuario(e, ['ADMINISTRACION']);
  for (const rol of await e.sql('SELECT id_rol, codigo FROM seguridad.rol')) idRol[rol.codigo] = Number(rol.id_rol);
});
afterAll(() => e?.cerrar());

const estado = async (metodo: 'post' | 'put' | 'patch', ruta: string, cuerpo: unknown, usuario: number) =>
  (await e.llamar(metodo, ruta, cuerpo, { usuario })).status;
const dejar = (id: number, roles: string[], usuario = direccion) =>
  estado('put', `seguridad/usuarios/${id}/roles`, { roles }, usuario);
const rolesDe = async (id: number) =>
  (
    await e.sql(
      `SELECT r.codigo FROM seguridad.usuario_rol ur JOIN seguridad.rol r USING (id_rol)
        WHERE ur.id_persona = $1 AND LOWER(ur.estado_registro) = 'activo' ORDER BY 1`,
      [id],
    )
  ).map(({ codigo }) => codigo);

it('dirección pone y quita el rol Contador, y queda anotado quién lo hizo', async () => {
  const id = await crearUsuario(e, ['CAJERO']);
  expect(await dejar(id, ['CAJERO', 'CONTADOR'])).toBe(200);
  expect(await rolesDe(id)).toEqual(['CAJERO', 'CONTADOR']);
  expect(await dejar(id, ['CONTADOR'])).toBe(200);
  expect(await dejar(id, ['CAJERO'])).toBe(200);
  expect(await rolesDe(id)).toEqual(['CAJERO']);
  const [{ n }] = await e.sql(
    `SELECT count(*)::int AS n FROM seguridad.auditoria
      WHERE tabla LIKE '%usuario_rol' AND id_usuario = $1 AND registro = $2`,
    [direccion, `${id}/${idRol.CONTADOR}`],
  );
  expect(n).toBeGreaterThanOrEqual(2);
});

it('también al dar acceso y desde la tabla de asignaciones', async () => {
  const alta = { id_persona: await crearPersona(e), nombre_usuario: unico('conta'), roles: ['CONTADOR'] };
  expect(await estado('post', 'personas/acceso', alta, administracion)).toBe(403);
  expect(await estado('post', 'personas/acceso', alta, direccion)).toBe(201);
  const id = await crearUsuario(e, []);
  const asignar = { id_persona: id, id_rol: idRol.CONTADOR };
  expect(await estado('post', 'seguridad/usuario-rol', asignar, direccion)).toBe(201);
  const quitar = { estado_registro: 'Inactivo' };
  expect(await estado('patch', `seguridad/usuario-rol/${id}/${idRol.CONTADOR}`, quitar, direccion)).toBe(200);
  expect(await rolesDe(id)).toEqual([]);
});

it('roles-asignables lo ofrece solo a dirección', async () => {
  for (const [usuario, esperado] of [
    [direccion, true],
    [administracion, false],
  ] as const) {
    const roles = (await e.ok('get', 'seguridad/roles-asignables', undefined, { usuario })) as Fila[];
    const asignable = Object.fromEntries(roles.map((rol: Fila) => [rol.codigo, rol.asignable]));
    expect(asignable).toMatchObject({ CONTADOR: esperado, CONTADOR_GENERAL: false, SUPER_ADMIN: false });
  }
});

describe('La excepción no abre nada más', () => {
  it('ni otros roles, ni a uno mismo, ni a administración', async () => {
    const id = await crearUsuario(e, ['CAJERO']);
    for (const rol of ['CONTADOR_GENERAL', 'ADMIN_GENERAL', 'SUPER_ADMIN', 'AUXILIAR_CONTABLE', 'LEGAL_SOCIETARIO']) {
      expect([rol, await dejar(id, [rol])]).toEqual([rol, 403]);
      expect([rol, await dejar(id, ['CONTADOR', rol])]).toEqual([rol, 403]);
    }
    expect(await dejar(id, ['CONTADOR'], administracion)).toBe(403);
    expect(await dejar(direccion, ['DIRECCION', 'CONTADOR'])).toBe(403);
    for (const propio of [direccion, String(direccion).padStart(8, '0')]) {
      const asignar = { id_persona: propio, id_rol: idRol.CONTADOR };
      expect(await estado('post', 'seguridad/usuario-rol', asignar, direccion)).toBeGreaterThanOrEqual(400);
    }
    expect(await rolesDe(direccion)).toEqual(['DIRECCION']);
    expect(await rolesDe(id)).toEqual(['CAJERO']);
  });

  it('ni los permisos del rol, ni permisos sueltos', async () => {
    const [permiso] = await e.sql(
      `SELECT id_permiso FROM seguridad.permiso WHERE codigo = 'CONTABILIDAD.TRANSACCION.CON_MOVIMIENTOS'`,
    );
    const id = await crearUsuario(e, ['CONTADOR']);
    const suelto = { id_persona: id, id_permiso: permiso.id_permiso, permitido: true };
    expect(await estado('post', 'seguridad/usuario-permiso', suelto, direccion)).toBe(403);
    const delRol = { id_rol: idRol.CONTADOR, id_permiso: permiso.id_permiso };
    expect(await estado('post', 'seguridad/rol-permiso', delRol, direccion)).toBe(403);
    expect(await estado('patch', `seguridad/rol/${idRol.CONTADOR}`, { nombre: 'Otro' }, direccion)).toBe(403);
  });

  it('ni la clave, el correo o la cuenta de un contador', async () => {
    const id = await crearUsuario(e, ['CONTADOR']);
    expect(await estado('post', `auth/usuarios/${id}/clave-temporal`, {}, direccion)).toBe(403);
    expect(await estado('patch', `personas/persona/${id}`, { email: 'x@example.invalid' }, direccion)).toBe(403);
    expect(await estado('patch', `personas/usuario/${id}`, { estado_registro: 'Inactivo' }, direccion)).toBe(403);
  });

  it('ni a quien tiene más que el rol Contador', async () => {
    const id = await crearUsuario(e, ['CONTADOR', 'ADMIN_GENERAL']);
    expect(await dejar(id, ['CONTADOR'])).toBe(403);
    expect(await dejar(id, [])).toBe(403);
    const jefe = await crearUsuario(e, ['CONTADOR'], { superUsuario: true });
    expect(await dejar(jefe, [])).toBe(403);
  });

  it('un rol Dirección desactivado no nombra a nadie', async () => {
    const ex = await crearUsuario(e, ['DIRECCION', 'ADMINISTRACION']);
    await e.sql(`UPDATE seguridad.usuario_rol SET estado_registro = 'Inactivo' WHERE id_persona = $1 AND id_rol = $2`, [
      ex,
      idRol.DIRECCION,
    ]);
    expect(await dejar(await crearUsuario(e, []), ['CONTADOR'], ex)).toBe(403);
  });
});
