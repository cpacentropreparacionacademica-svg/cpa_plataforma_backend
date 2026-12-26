import { Client } from 'pg';
import { ResourceMetadataService } from '../../src/common/services/resource-metadata.service';
import { crearEstudiante, crearPersona, unico } from '../etapa1/datos';
import { crearEntorno, Entorno } from '../etapa1/entorno';
import { crearUsuario } from './personas';

jest.setTimeout(180000);

let e: Entorno;
let administracion: number;

beforeAll(async () => {
  e = await crearEntorno('identidad', { permisosReales: true });
  administracion = await crearUsuario(e, ['ADMINISTRACION']);
});
afterAll(() => e?.cerrar());

const editar = async (ruta: string, cambio: object) =>
  (await e.llamar('patch', `personas/${ruta}`, cambio, { usuario: administracion })).status;

it('el mismo correo escrito de otra forma sigue siendo el mismo', async () => {
  const correo = `jos\u00e9.${unico('d')}@example.invalid`;
  expect(await editar(`persona/${await crearUsuario(e, ['CAJERO'])}`, { email: correo })).toBe(200);
  const formas: Record<string, string> = {
    mayúsculas: correo.toUpperCase(),
    'tilde aparte': correo.normalize('NFD'),
    tabulador: `\t${correo}\n`,
    'espacio duro': `\u00a0${correo}`,
    invisible: `${correo}\u200b`,
    'espacio ancho': `\u3000${correo}`,
    'arroba ancha': correo.replace('@', '\uff20'),
  };
  for (const [forma, email] of Object.entries(formas)) {
    const otro = await crearUsuario(e, ['CAJERO']);
    expect([forma, await editar(`persona/${otro}`, { email })]).toEqual([forma, 409]);
    expect([forma, await editar(`usuario/${otro}`, { nombre_usuario: email })]).toEqual([forma, 409]);
  }
  // Sin tilde es otra dirección.
  expect(await editar(`persona/${await crearUsuario(e, ['CAJERO'])}`, { email: correo.replace('\u00e9', 'e') })).toBe(
    200,
  );
});

it('un espacio de más no crea un segundo usuario con el mismo nombre', async () => {
  const [{ nombre_usuario: nombre }] = await e.sql(
    'SELECT nombre_usuario FROM persona.persona_usuario WHERE id_persona = $1',
    [await crearUsuario(e, ['CAJERO'])],
  );
  const alta = e.sql(
    `INSERT INTO persona.persona_usuario (id_persona, nombre_usuario, contrasena_hash) VALUES ($1, $2, 'x')`,
    [await crearPersona(e), ` ${nombre} `],
  );
  await expect(alta).rejects.toThrow('Ese nombre ya sirve para entrar a otra cuenta');
});

it.each(['correo', 'usuario'])('poner el correo y crear la cuenta a la vez, primero el %s', async (primero) => {
  const correo = `${unico('carrera')}@example.invalid`;
  await e.sql('UPDATE persona.persona SET email = $2 WHERE id_persona = $1', [await crearUsuario(e, []), correo]);
  const persona = await crearPersona(e);
  const ponerCorreo = `UPDATE persona.persona SET email = '${correo}' WHERE id_persona = ${persona}`;
  const crearCuenta = `INSERT INTO persona.persona_usuario (id_persona, nombre_usuario, contrasena_hash)
    VALUES (${persona}, '${unico('carrera')}', 'x')`;
  const [antes, despues] = primero === 'correo' ? [ponerCorreo, crearCuenta] : [crearCuenta, ponerCorreo];
  const [uno, otro] = [new Client(), new Client()];
  await Promise.all([uno.connect(), otro.connect()]);
  try {
    await uno.query('BEGIN');
    await uno.query(antes);
    const segundo = otro.query(despues).then(
      () => 'aceptado',
      (error: { code: string }) => error.code,
    );
    await new Promise((seguir) => setTimeout(seguir, 300));
    await uno.query('COMMIT');
    expect(await segundo).toBe('23505');
  } finally {
    await Promise.all([uno.end(), otro.end()]);
  }
});

it('quien ya tenía un correo repetido se puede editar; volver a repetirlo no', async () => {
  const [uno, otro] = [await crearUsuario(e, ['CAJERO']), await crearUsuario(e, ['CAJERO'])];
  const email = `${unico('previo')}@example.invalid`;
  await e.db.transaction(async (manager) => {
    await manager.query(`SET LOCAL session_replication_role = 'replica'`);
    await manager.query('UPDATE persona.persona SET email = $1 WHERE id_persona = ANY ($2::bigint[])', [
      email,
      [uno, otro],
    ]);
  });
  expect(await editar(`persona/${otro}`, { telefono: '70000002', email })).toBe(200);
  expect(await editar(`persona/${otro}`, { email: `nuevo.${email}` })).toBe(200);
  expect(await editar(`persona/${otro}`, { email })).toBe(409);
});

it('una operación en curso no pide otra conexión, ni recién arrancada la API', async () => {
  const estudiante = await crearEstudiante(e);
  const metadatos = e.app.get(ResourceMetadataService) as unknown as { cache: Map<string, unknown> };
  const { max } = (e.db.driver as unknown as { master: { options: { max: number } } }).master.options;
  const ocupadas = await Promise.all(
    Array.from({ length: max - 1 }, async () => {
      const conexion = e.db.createQueryRunner();
      await conexion.connect();
      return conexion;
    }),
  );
  try {
    metadatos.cache.clear();
    expect(await editar(`estudiante/${estudiante}`, { nombres: 'Otro', carrera: 'Leyes' })).toBe(200);
    metadatos.cache.clear();
    const items = [unico('B'), unico('B')].map((codigo) => ({ codigo, nombre: 'Sede' }));
    const usuario = { usuario: administracion };
    expect((await e.llamar('post', 'infraestructura/sucursal/batch', { items }, usuario)).status).toBe(201);
  } finally {
    await Promise.all(ocupadas.map((conexion) => conexion.release()));
  }
});
