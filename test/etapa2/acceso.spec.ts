import { crearEscuela, crearEstudiante, crearPersona, crearProducto, unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { crearFichaTutor, crearUsuario } from './personas';

jest.setTimeout(180000);

let e: Entorno;
let administracion: number;
let general: number;
let direccion: number;
let superusuario: number;

beforeAll(async () => {
  e = await crearEntorno('acceso', { permisosReales: true });
  administracion = await crearUsuario(e, ['ADMINISTRACION']);
  general = await crearUsuario(e, ['ADMIN_GENERAL']);
  direccion = await crearUsuario(e, ['DIRECCION']);
  superusuario = await crearUsuario(e, [], { superUsuario: true });
});
afterAll(() => e?.cerrar());

const contarPersonas = async () => Number((await e.sql('SELECT COUNT(*) AS n FROM persona.persona'))[0].n);
const rolesDe = async (id: number) =>
  (
    await e.sql(
      `SELECT r.codigo FROM seguridad.usuario_rol ur JOIN seguridad.rol r USING (id_rol)
        WHERE ur.id_persona = $1 AND LOWER(ur.estado_registro) = 'activo' ORDER BY 1`,
      [id],
    )
  ).map(({ codigo }) => codigo);

describe('Crear acceso sobre una ficha existente', () => {
  it('al tutor le da su rol, clave temporal y ninguna persona nueva', async () => {
    const idPersona = await crearPersona(e, 'Tutora Nueva');
    const idTutor = await crearFichaTutor(e, idPersona);
    const candidato = await e.ok('get', 'personas/acceso/candidatos?search=tutora%20nueva', undefined, {
      usuario: administracion,
    });
    expect(candidato.map((f: Fila) => Number(f.id_tutor))).toEqual([idTutor]);

    const antes = await contarPersonas();
    const cuerpo = { id_tutor: idTutor, nombre_usuario: unico('tutora') };
    const data = await e.ok('post', 'personas/acceso', cuerpo, { usuario: administracion });
    expect(await contarPersonas()).toBe(antes);
    expect([Number(data.id_persona), data.debe_cambiar_contrasena, data.roles, data.avisos]).toEqual([
      idPersona,
      true,
      ['TUTOR_DOCENTE'],
      [],
    ]);
    expect(data.clave_temporal).toMatch(/^(\w{4}-){3}\w{4}$/);
    expect(JSON.stringify(await e.sql('SELECT antes, despues, detalle FROM seguridad.auditoria'))).not.toContain(
      data.clave_temporal,
    );

    const menu = await e.ok('get', 'auth/privateAuth/menu', undefined, { usuario: idPersona });
    expect([menu.inicio, Number(menu.ficha.id_tutor)]).toEqual(['tutor', idTutor]);
    expect(menu.menu.map((area: Fila) => area.codigo)).toEqual(['tutor', 'servicios_educativos']);

    const otra = await e.llamar(
      'post',
      'personas/acceso',
      { ...cuerpo, nombre_usuario: unico('x') },
      { usuario: general },
    );
    expect([otra.status, otra.body.error.code]).toEqual([409, 'YA_TIENE_ACCESO']);
  });

  it('dos intentos a la vez crean un solo usuario', async () => {
    const id = await crearPersona(e);
    const estados = await Promise.all(
      [1, 2, 3].map(() =>
        e.llamar(
          'post',
          'personas/acceso',
          { id_persona: id, nombre_usuario: unico('doble'), roles: ['CAJERO'] },
          { usuario: administracion },
        ),
      ),
    );
    expect(estados.map(({ status }) => status).sort()).toEqual([201, 409, 409]);
  });

  it('explica lo que falta o no existe', async () => {
    const id = await crearPersona(e);
    const pedir = async (cuerpo: object) => {
      const { status, body } = await e.llamar(
        'post',
        'personas/acceso',
        { nombre_usuario: unico('u'), ...cuerpo },
        { usuario: general },
      );
      return [status, body.error?.code];
    };
    expect(await pedir({})).toEqual([400, 'DATO_INVALIDO']);
    expect(await pedir({ id_persona: id, id_tutor: 1 })).toEqual([400, 'DATO_INVALIDO']);
    expect(await pedir({ id_persona: id })).toEqual([422, 'DATO_OBLIGATORIO']);
    expect(await pedir({ id_persona: id, roles: ['INVENTADO'] })).toEqual([422, 'OPCION_NO_VALIDA']);
    expect(await pedir({ id_tutor: 99999999 })).toEqual([422, 'REFERENCIA_INEXISTENTE']);
    expect(await pedir({ id_persona: 99999999, roles: ['CAJERO'] })).toEqual([422, 'REFERENCIA_INEXISTENTE']);
    expect((await pedir({ id_persona: id, roles: ['CAJERO'], es_super_usuario: true }))[0]).toBe(400);
  });

  it('un rol anotado antes de tener usuario no se activa solo', async () => {
    const id = await crearPersona(e);
    await e.sql(
      `INSERT INTO seguridad.usuario_rol (id_persona, id_rol) SELECT $1, id_rol FROM seguridad.rol WHERE codigo = 'SUPER_ADMIN'`,
      [id],
    );
    const cuerpo = { id_persona: id, nombre_usuario: unico('previo'), roles: ['CAJERO'] };
    await e.ok('post', 'personas/acceso', cuerpo, { usuario: administracion });
    expect(await rolesDe(id)).toEqual(['CAJERO']);
  });

  it('el alta de usuario reutiliza a la persona y no duplica correos', async () => {
    const id = await crearPersona(e);
    const email = `${unico('correo')}@example.invalid`;
    await e.sql('UPDATE persona.persona SET email = $2 WHERE id_persona = $1', [id, email]);
    const alta = (persona: object) =>
      e.llamar(
        'post',
        'personas/usuario/registrar',
        { persona, usuario: { nombre_usuario: unico('alta') }, roles: ['CAJERO'] },
        { usuario: general },
      );
    expect((await alta({ nombres: 'Copia', email: email.toUpperCase() })).status).toBe(409);
    const { status, body } = await alta({ id_persona: id });
    expect([status, Number(body.data.persona.id_persona)]).toEqual([201, id]);
    expect([body.data.usuario.debe_cambiar_contrasena, Boolean(body.data.usuario.clave_temporal)]).toEqual([
      true,
      true,
    ]);
  });

  it('el alta de tutor sobre una persona existente no crea otra', async () => {
    const id = await crearPersona(e);
    const antes = await contarPersonas();
    const tutor = { pago_por_hora: 40, nivel_experiencia: 'SENIOR', tipo_estudiante_especialidad: 'UNIVERSITARIO' };
    const data = await e.ok('post', 'personas/tutor/registrar', { id_persona: id, tutor }, { usuario: general });
    expect([Number(data.tutor.id_persona), await contarPersonas()]).toEqual([id, antes]);
    const cambio = { id_persona: superusuario, pago_por_hora: 50 };
    const editado = await e.ok('patch', `personas/tutor/${data.tutor.id_tutor}`, cambio, { usuario: general });
    expect([Number(editado.id_persona), Number(editado.pago_por_hora)]).toEqual([id, 50]);
  });
});

describe('Nadie da más de lo que tiene', () => {
  const cambiar = (id: number, roles: string[], usuario: number) =>
    e.llamar('put', `seguridad/usuarios/${id}/roles`, { roles }, { usuario });

  it('cambia roles dentro de su alcance y nunca los propios', async () => {
    const id = await crearUsuario(e, ['CAJERO']);
    expect((await cambiar(id, ['TUTOR_DOCENTE', 'COORDINADOR_ACADEMICO'], administracion)).status).toBe(200);
    expect(await rolesDe(id)).toEqual(['COORDINADOR_ACADEMICO', 'TUTOR_DOCENTE']);
    for (const rol of ['CONTADOR', 'DIRECCION', 'SUPER_ADMIN']) {
      expect((await cambiar(id, [rol], administracion)).status).toBe(403);
    }
    expect((await cambiar(administracion, ['CAJERO'], administracion)).status).toBe(403);
    expect(await rolesDe(id)).toEqual(['COORDINADOR_ACADEMICO', 'TUTOR_DOCENTE']);
    const { body } = await cambiar(id, ['CONTADOR', 'ADMINISTRACION'], superusuario);
    expect(body.data.avisos).toHaveLength(1);
  });

  it('no toca la cuenta de alguien con más permisos', async () => {
    const intentos = [
      await cambiar(direccion, ['CAJERO'], administracion),
      await e.llamar(
        'patch',
        `personas/usuario/${direccion}`,
        { estado_registro: 'Inactivo' },
        { usuario: administracion },
      ),
      await e.llamar('post', `auth/usuarios/${direccion}/clave-temporal`, {}, { usuario: administracion }),
      await cambiar(superusuario, [], direccion),
    ];
    expect(intentos.map(({ status }) => status)).toEqual([403, 403, 403, 403]);
    expect(await rolesDe(direccion)).toEqual(['DIRECCION']);
  });

  it('roles-asignables dice cuáles puede dar cada quien', async () => {
    const asignables = async (usuario: number) =>
      (await e.ok('get', 'seguridad/roles-asignables', undefined, { usuario }))
        .filter((rol: Fila) => rol.asignable && rol.clase === 'OPERATIVO')
        .map((rol: Fila) => rol.codigo)
        .sort();
    expect(await asignables(administracion)).toEqual([
      'ADMINISTRACION',
      'CAJERO',
      'COORDINADOR_ACADEMICO',
      'TUTOR_DOCENTE',
    ]);
    expect(await asignables(superusuario)).toHaveLength(7);
  });

  it('el catálogo de permisos y la clase de un rol no se cambian por la API', async () => {
    const [permiso] = await e.sql('SELECT id_permiso FROM seguridad.permiso LIMIT 1');
    const [rol] = await e.sql(`SELECT id_rol FROM seguridad.rol WHERE codigo = 'CAJERO'`);
    const usuario = { usuario: general };
    const cambio = { estado_registro: 'Activo' };
    expect((await e.llamar('patch', `seguridad/permiso/${permiso.id_permiso}`, cambio, usuario)).status).toBe(403);
    await e.ok('patch', `seguridad/rol/${rol.id_rol}`, { clase: 'HEREDADO', nombre: 'Cajero' }, usuario);
    expect((await e.sql(`SELECT clase FROM seguridad.rol WHERE codigo = 'CAJERO'`))[0].clase).toBe('OPERATIVO');
  });
});

describe('La ficha de la persona también protege la cuenta', () => {
  const fichas = async (idPersona: number): Promise<string[]> => {
    const idTutor = await crearFichaTutor(e, idPersona);
    return [`personas/persona/${idPersona}`, `personas/tutor/${idTutor}`];
  };

  it('un administrador no cambia datos de un superusuario, ni individual ni en lote', async () => {
    const usuario = { usuario: general };
    const [persona, tutor] = await fichas(superusuario);
    for (const ruta of [persona, tutor]) {
      for (const cambio of [{ email: 'otro@example.invalid' }, { nombres: 'Otro' }]) {
        expect((await e.llamar('patch', ruta, cambio, usuario)).status).toBe(403);
      }
    }
    expect((await e.llamar('patch', persona, { estado_registro: 'Inactivo' }, usuario)).status).toBe(403);
    const item = { id_persona: superusuario, email: 'otro@example.invalid' };
    expect((await e.llamar('patch', 'personas/persona/batch', { items: [item] }, usuario)).status).toBe(403);
    const importar = { mode: 'update', items: [item] };
    expect((await e.llamar('post', 'personas/persona/batch/process', importar, usuario)).status).toBe(403);
    const [{ email }] = await e.sql('SELECT email FROM persona.persona WHERE id_persona = $1', [superusuario]);
    expect(email).toBeNull();
    // Guardar la ficha tal como se leyó no es un cambio.
    const actual = await e.ok('get', persona, undefined, usuario);
    expect((await e.llamar('put', persona, actual, usuario)).status).toBe(200);
  });

  it('con menos permisos se corrige el teléfono, no el correo', async () => {
    const usuario = { usuario: administracion };
    const [persona] = await fichas(direccion);
    expect((await e.llamar('patch', persona, { telefono: '70000001' }, usuario)).status).toBe(200);
    expect((await e.llamar('patch', persona, { email: 'x@example.invalid' }, usuario)).status).toBe(403);
    const cajero = await crearUsuario(e, ['CAJERO']);
    const cambio = { email: `${unico('c')}@example.invalid` };
    expect((await e.llamar('patch', `personas/persona/${cajero}`, cambio, usuario)).status).toBe(200);
  });
});

it('el selector entrega solo número y nombre', async () => {
  const cajero = await crearUsuario(e, ['CAJERO']);
  await crearEscuela(e);
  await crearEstudiante(e);
  await crearProducto(e);
  await e.sql(`INSERT INTO persona.proveedor (nombre_proveedor) VALUES ('Papelera')`);
  const elegir = (tipo: string, buscar = '') =>
    e.ok('get', `personas/selector?tipo=${tipo}&search=${buscar}`, undefined, { usuario: cajero });
  for (const tipo of ['estudiante', 'tutor', 'aula', 'materia', 'producto', 'proveedor', 'sucursal']) {
    const filas = await elegir(tipo);
    expect([tipo, Object.keys(filas[0] ?? {}).sort()]).toEqual([tipo, ['id', 'nombre']]);
  }
  for (const tipo of ['empleado', 'tienda', 'unidad_educativa', 'producto_educativo']) await elegir(tipo);
  expect((await elegir('proveedor', 'PAPELERA')).map((fila: Fila) => fila.nombre)).toEqual(['Papelera']);
  await e.sql(`UPDATE persona.proveedor SET estado_registro = 'Inactivo'`);
  expect(await elegir('proveedor')).toEqual([]);
  expect((await e.llamar('get', 'personas/selector?tipo=otro', undefined, { usuario: cajero })).status).toBe(400);
});
