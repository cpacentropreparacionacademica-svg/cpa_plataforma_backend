import { crearPersona, unico } from './datos';
import { crearEntorno, Entorno } from './entorno';

jest.setTimeout(180000);

let e: Entorno;
const usuarios: Record<string, number> = {};

beforeAll(async () => {
  e = await crearEntorno('permisos', { permisosReales: true });
  for (const rol of ['SIN_ROL', 'CONTADOR_GENERAL', 'CONTADOR', 'CAJERO', 'ADMIN_GENERAL', 'DIRECCION']) {
    const id = await crearPersona(e, rol);
    await e.sql(
      `INSERT INTO persona.persona_usuario (id_persona, nombre_usuario, contrasena_hash, es_super_usuario) VALUES ($1, $2, 'x', false)`,
      [id, unico(rol)],
    );
    await e.sql(
      `INSERT INTO seguridad.usuario_rol (id_persona, id_rol) SELECT $1, id_rol FROM seguridad.rol WHERE codigo::text = $2`,
      [id, rol],
    );
    usuarios[rol] = id;
  }
});
afterAll(() => e?.cerrar());

const RUTAS = [
  ['post', 'contabilidad/venta-producto/registrar'],
  ['post', 'contabilidad/venta-clase/registrar'],
  ['post', 'contabilidad/venta-clase/registrar-batch'],
  ['post', 'contabilidad/transaccion/con-movimientos'],
  ['post', 'contabilidad/transaccion/1/revert'],
  ['post', 'contabilidad/venta/1/anular'],
  ['get', 'contabilidad/reportes/periodos'],
  ['post', 'contabilidad/reportes/periodos'],
  ['post', 'contabilidad/reportes/periodos/1/cerrar'],
  ['post', 'contabilidad/reportes/periodos/1/reabrir'],
  ['post', 'administracion/empleado-registro-pago/registrar'],
  ['post', 'administracion/empleado/registrar'],
] as const;

it.each(RUTAS)('%s %s exige permiso', async (metodo, ruta) => {
  const cuerpo = metodo === 'get' ? undefined : {};
  expect((await e.llamar(metodo, ruta, cuerpo, { usuario: usuarios.SIN_ROL })).status).toBe(403);
  // Con el permiso, el pedido llega a la validación: cualquier cosa menos un rechazo de acceso.
  const autorizado = ruta.endsWith('/reabrir') ? usuarios.DIRECCION : usuarios.ADMIN_GENERAL;
  expect((await e.llamar(metodo, ruta, cuerpo, { usuario: autorizado })).status).not.toBe(403);
});

it('las opciones de formularios piden sesión, no permiso', async () => {
  expect((await e.llamar('get', 'catalogos/opciones', undefined, { usuario: null })).status).toBe(401);
  expect((await e.llamar('get', 'catalogos/opciones', undefined, { usuario: usuarios.SIN_ROL })).status).toBe(200);
});

it('el contador cierra; solo dirección reabre', async () => {
  const contador = { usuario: usuarios.CONTADOR_GENERAL };
  const periodo = await e.ok('post', 'contabilidad/reportes/periodos', { anio: 2026, mes: 3 }, contador);
  const ruta = `contabilidad/reportes/periodos/${periodo.id_periodo}`;
  await e.ok('post', `${ruta}/cerrar`, {}, contador);
  const motivo = { motivo: 'Corrección autorizada por dirección' };
  for (const rol of ['CONTADOR_GENERAL', 'CONTADOR', 'CAJERO', 'ADMIN_GENERAL']) {
    expect((await e.llamar('post', `${ruta}/reabrir`, motivo, { usuario: usuarios[rol] })).status).toBe(403);
  }
  await e.ok('post', `${ruta}/reabrir`, motivo, { usuario: usuarios.DIRECCION });
});

it('ni un permiso directo ni otro rol permiten reabrir', async () => {
  const periodo = await e.ok(
    'post',
    'contabilidad/reportes/periodos',
    { anio: 2026, mes: 4 },
    { usuario: usuarios.ADMIN_GENERAL },
  );
  const ruta = `contabilidad/reportes/periodos/${periodo.id_periodo}`;
  await e.ok('post', `${ruta}/cerrar`, {}, { usuario: usuarios.CONTADOR_GENERAL });
  await e.sql(
    `INSERT INTO seguridad.usuario_permiso (id_persona, id_permiso, permitido)
     SELECT $1, id_permiso, true FROM seguridad.permiso WHERE codigo = 'CONTABILIDAD.PERIODO.REABRIR'`,
    [usuarios.CONTADOR_GENERAL],
  );
  await e.sql(
    `INSERT INTO seguridad.rol_permiso (id_rol, id_permiso) SELECT r.id_rol, p.id_permiso
       FROM seguridad.rol r, seguridad.permiso p
      WHERE r.codigo::text = 'CONTADOR' AND p.codigo = 'CONTABILIDAD.PERIODO.REABRIR'`,
  );
  const { AuthRepository } = await import('../../src/modules/auth/auth.repository');
  const verPermisos = async (id: number) =>
    (await e.app.get(AuthRepository, { strict: false }).getEffectivePermissionsByIdPersona(String(id))).map(
      (p) => p.codigo,
    );
  const motivo = { motivo: 'Sin autorización de dirección' };
  for (const rol of ['CONTADOR_GENERAL', 'CONTADOR', 'ADMIN_GENERAL']) {
    expect((await e.llamar('post', `${ruta}/reabrir`, motivo, { usuario: usuarios[rol] })).status).toBe(403);
    expect(await verPermisos(usuarios[rol])).not.toContain('CONTABILIDAD.PERIODO.REABRIR');
  }
  expect(await verPermisos(usuarios.DIRECCION)).toContain('CONTABILIDAD.PERIODO.REABRIR');
  await e.ok('post', `${ruta}/reabrir`, motivo, { usuario: usuarios.DIRECCION });
});

it('el cajero vende, pero no anula ni asienta', async () => {
  const cajero = { usuario: usuarios.CAJERO };
  expect((await e.llamar('post', 'contabilidad/venta-producto/registrar', {}, cajero)).status).toBe(400);
  for (const ruta of ['contabilidad/venta/1/anular', 'contabilidad/transaccion/con-movimientos']) {
    expect((await e.llamar('post', ruta, {}, cajero)).status).toBe(403);
  }
});
