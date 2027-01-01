import { crearPersona, unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { crearUsuario } from './personas';

jest.setTimeout(180000);

let e: Entorno;
let direccion: number;
let admin: number;

beforeAll(async () => {
  e = await crearEntorno('auditoria', { permisosReales: true });
  direccion = await crearUsuario(e, ['DIRECCION']);
  admin = await crearUsuario(e, ['ADMIN_GENERAL']);
});
afterAll(() => e?.cerrar());

const rastro = (tabla: string, registro: unknown): Promise<Fila[]> =>
  e.sql('SELECT * FROM seguridad.auditoria WHERE tabla = $1 AND registro = $2 ORDER BY id_auditoria', [
    tabla,
    String(registro),
  ]);
const crearSucursal = (usuario: number) =>
  e.ok('post', 'infraestructura/sucursal', { codigo: unico('S'), nombre: 'Norte' }, { usuario });

describe('Qué se guarda', () => {
  it('crear y editar dejan quién, desde dónde, antes y después', async () => {
    const { id_sucursal: id } = await crearSucursal(admin);
    await e.ok('patch', `infraestructura/sucursal/${id}`, { nombre: 'Sur' }, { usuario: direccion });
    const filas = await rastro('infraestructura.sucursal', id);
    expect(filas.map((f) => [f.accion, Number(f.id_usuario), f.origen])).toEqual([
      ['CREAR', admin, 'API'],
      ['MODIFICAR', direccion, 'API'],
    ]);
    expect(filas[0].despues.nombre).toBe('Norte');
    expect([filas[1].antes, filas[1].despues]).toEqual([{ nombre: 'Norte' }, { nombre: 'Sur' }]);
    expect(filas[1].ip).toContain('127.0.0.1');
    expect(filas[1].operacion).toBe(`PATCH /api/infraestructura/sucursal/${id}`);
    expect(filas[1].solicitud).toBeTruthy();
  });

  it('editar sin cambiar nada no deja rastro', async () => {
    const { id_sucursal: id } = await crearSucursal(admin);
    await e.ok('patch', `infraestructura/sucursal/${id}`, { nombre: 'Norte' }, { usuario: direccion });
    expect(await rastro('infraestructura.sucursal', id)).toHaveLength(1);
  });

  it('un lote importado queda anotado fila por fila', async () => {
    const items = [1, 2, 3].map(() => ({ codigo: unico('L'), nombre: 'Lote' }));
    const { status, body } = await e.llamar(
      'post',
      'infraestructura/sucursal/batch/process',
      { mode: 'create', items },
      { usuario: admin },
    );
    expect(status).toBe(201);
    for (const { id_sucursal: id } of body.data) {
      const [fila] = await rastro('infraestructura.sucursal', id);
      expect([Number(fila.id_usuario), fila.accion]).toEqual([admin, 'CREAR']);
    }
  });

  it('si el cambio se deshace, su rastro también', async () => {
    const contar = async () => Number((await e.sql('SELECT COUNT(*) AS n FROM seguridad.auditoria'))[0].n);
    const antes = await contar();
    const repetido = { codigo: unico('R'), nombre: 'Uno' };
    const cuerpo = { items: [repetido, repetido] };
    expect((await e.llamar('post', 'infraestructura/sucursal/batch', cuerpo, { usuario: admin })).status).toBe(409);
    expect(await contar()).toBe(antes);
  });

  it('peticiones simultáneas no se cruzan de autor', async () => {
    const usuarios = Array.from({ length: 30 }, (_, i) => (i % 2 ? admin : direccion));
    const creadas = await Promise.all(usuarios.map((usuario) => crearSucursal(usuario)));
    for (const [i, { id_sucursal: id }] of creadas.entries()) {
      const [fila] = await rastro('infraestructura.sucursal', id);
      expect(Number(fila.id_usuario)).toBe(usuarios[i]);
      expect(Number(creadas[i].id_usuario_creador)).toBe(usuarios[i]);
    }
  });

  it('nadie se hace pasar por otro al crear ni al editar', async () => {
    const cuerpo = { codigo: unico('F'), nombre: 'Falsa', id_usuario_creador: direccion, fecha_registro: '2001-01-01' };
    const fila = await e.ok('post', 'infraestructura/sucursal', cuerpo, { usuario: admin });
    expect(Number(fila.id_usuario_creador)).toBe(admin);
    expect(new Date(fila.fecha_registro).getFullYear()).toBeGreaterThan(2020);
    const escuela = { nombre: unico('Colegio'), categoria: 'privada', id_usuario: direccion };
    const unidad = await e.ok('post', 'personas/unidad-educativa', escuela, { usuario: admin });
    expect(Number(unidad.id_usuario)).toBe(admin);
    const ruta = `personas/unidad-educativa/${unidad.id_unidad_educativa}`;
    const editada = await e.ok('patch', ruta, { nombre: unico('Colegio'), id_usuario: direccion }, { usuario: admin });
    expect(Number(editada.id_usuario)).toBe(admin);
  });

  it('el SQL directo queda anotado como tal', async () => {
    const id = await crearPersona(e);
    const [fila] = await rastro('persona.persona', id);
    expect([fila.origen, fila.id_usuario, Boolean(fila.usuario)]).toEqual(['BASE', null, true]);
  });

  it('claves y hashes no se guardan: solo que la clave cambió', async () => {
    const id = await crearUsuario(e);
    await e.sql(`UPDATE persona.persona_usuario SET contrasena_hash = 'scrypt$secreto' WHERE id_persona = $1`, [id]);
    const filas = await rastro('persona.persona_usuario', id);
    expect(filas).toHaveLength(2);
    expect(filas[1].despues).toEqual({ clave_cambiada: true });
    expect(JSON.stringify(filas)).not.toMatch(/scrypt|contrasena_hash/);
  });

  it('dar un rol queda anotado', async () => {
    const id = await crearUsuario(e);
    await e.ok('put', `seguridad/usuarios/${id}/roles`, { roles: ['CAJERO'] }, { usuario: direccion });
    const [rol] = await e.sql(`SELECT id_rol FROM seguridad.rol WHERE codigo = 'CAJERO'`);
    const [fila] = await rastro('seguridad.usuario_rol', `${id}/${rol.id_rol}`);
    expect([fila.accion, Number(fila.id_usuario)]).toEqual(['CREAR', direccion]);
  });

  it('todas las tablas de negocio están cubiertas', async () => {
    const sinRastro = await e.sql(
      `SELECT format('%s.%s', n.nspname, c.relname) AS tabla
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'zz_auditoria')
        ORDER BY 1`,
    );
    expect(sinRastro.map(({ tabla }) => tabla)).toEqual([
      // No se editan y guardan quién los subió; a qué asiento pertenecen sí queda en su rastro.
      'contabilidad.adjunto',
      // Un contador: el rastro queda en cada documento que toma su número.
      'infraestructura.correlativo_documento',
      'infraestructura.operacion_idempotente',
      'infraestructura.schema_migrations',
      // No se editan y guardan quién las subió; cuál usa cada producto sí queda en su rastro.
      'inventario.foto',
      'seguridad.action_log',
      'seguridad.auditoria',
      // Números al azar que duran minutos; el ingreso que resulta sí queda.
      'seguridad.reto_llave',
      'seguridad.usuario_token_accion',
      // De la agenda: su propio historial y lo que la base calcula a partir de las citas.
      'servicios_educativos.agenda_choque_previo',
      'servicios_educativos.agenda_fondo',
      'servicios_educativos.agenda_ocupacion',
      // Los escribe el reloj; la agenda de la que salen sí queda auditada.
      'servicios_educativos.aviso',
      'servicios_educativos.aviso_clase',
      'servicios_educativos.aviso_envio',
      'servicios_educativos.aviso_promesa',
      'servicios_educativos.cita_evento',
      'servicios_educativos.cita_operacion',
    ]);
  });
});

describe('Solo se agrega', () => {
  it('ni editar, ni borrar, ni vaciar', async () => {
    for (const sql of [
      `UPDATE seguridad.auditoria SET usuario = 'otro'`,
      'DELETE FROM seguridad.auditoria',
      'TRUNCATE seguridad.auditoria',
    ]) {
      await expect(e.sql(sql)).rejects.toThrow('no se edita ni se borra');
    }
  });

  it('la depuración respeta la retención y deja constancia', async () => {
    await expect(e.sql(`SELECT seguridad.fn_auditoria_depurar(now() - interval '1 year')`)).rejects.toThrow(
      '120 meses',
    );
    await e.sql(`INSERT INTO seguridad.auditoria (fecha, accion) VALUES (now() - interval '11 years', 'CREAR')`);
    const [{ filas }] = await e.sql(`SELECT seguridad.fn_auditoria_depurar(now() - interval '10 years') AS filas`);
    expect(Number(filas)).toBe(1);
    const [ultima] = await e.sql('SELECT accion, detalle FROM seguridad.auditoria ORDER BY id_auditoria DESC LIMIT 1');
    expect([ultima.accion, ultima.detalle.filas]).toEqual(['DEPURAR', 1]);
  });
});

describe('Consulta', () => {
  it('filtra, pagina y muestra antes y después en el detalle', async () => {
    const { id_sucursal: id } = await crearSucursal(admin);
    await e.ok('patch', `infraestructura/sucursal/${id}`, { nombre: 'Este' }, { usuario: admin });
    const ruta = `auditoria?tabla=infraestructura.sucursal&registro=${id}&id_usuario=${admin}`;
    const { body } = await e.llamar('get', `${ruta}&limit=1`, undefined, { usuario: direccion });
    expect([body.total, body.data.length, body.data[0].campos]).toEqual([2, 1, ['nombre']]);
    const detalle = await e.ok('get', `auditoria/${body.data[0].id_auditoria}`, undefined, { usuario: direccion });
    expect([detalle.antes, detalle.despues]).toEqual([{ nombre: 'Norte' }, { nombre: 'Este' }]);
    const futuro = await e.llamar('get', `${ruta}&desde=2999-01-01`, undefined, { usuario: direccion });
    expect(futuro.body.total).toBe(0);
  });

  it('rechaza filtros desconocidos y no ofrece escritura', async () => {
    const usuario = direccion;
    for (const filtro of ['otro=1', 'accion=x;y', 'desde=2026-02-31', 'id_usuario=abc']) {
      expect((await e.llamar('get', `auditoria?${filtro}`, undefined, { usuario })).status).toBe(400);
    }
    expect((await e.llamar('post', 'auditoria', {}, { usuario })).status).toBe(404);
    expect((await e.llamar('patch', 'auditoria/1', {}, { usuario })).status).toBe(404);
    expect((await e.llamar('get', 'auditoria/999999999', undefined, { usuario })).status).toBe(404);
  });
});
