import { crearEscuela, crearEstudiante, crearPersona, unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { crearUsuario } from './personas';

jest.setTimeout(180000);

let e: Entorno;
let administracion: number;
let superusuario: number;
const CORREO = 'jefatura@example.invalid';

beforeAll(async () => {
  e = await crearEntorno('revision', { permisosReales: true });
  administracion = await crearUsuario(e, ['ADMINISTRACION']);
  superusuario = await crearUsuario(e, [], { superUsuario: true });
  await e.sql('UPDATE persona.persona SET email = $2 WHERE id_persona = $1', [superusuario, CORREO]);
});
afterAll(() => e?.cerrar());

const estado = async (metodo: 'get' | 'post' | 'put' | 'patch', ruta: string, cuerpo: unknown, usuario: number) =>
  (await e.llamar(metodo, ruta, cuerpo, { usuario })).status;

it('muchas altas y cambios de rol a la vez no agotan las conexiones', async () => {
  const cuentas = await Promise.all(Array.from({ length: 30 }, () => crearUsuario(e, ['CAJERO'])));
  const personas = await Promise.all(Array.from({ length: 30 }, () => crearPersona(e)));
  const estados = await Promise.all([
    ...cuentas.map((id) =>
      estado('put', `seguridad/usuarios/${id}/roles`, { roles: ['TUTOR_DOCENTE'] }, administracion),
    ),
    ...personas.map((id) =>
      estado(
        'post',
        'personas/acceso',
        { id_persona: id, nombre_usuario: unico('varios'), roles: ['CAJERO'] },
        administracion,
      ),
    ),
  ]);
  expect(new Set(estados)).toEqual(new Set([200, 201]));
});

describe('Lo que identifica a una cuenta no se repite en otra', () => {
  it('ni el correo ni el usuario de alguien sirven para otra persona', async () => {
    const cajero = await crearUsuario(e, ['CAJERO']);
    const editar = (ruta: string, cambio: object) => estado('patch', `personas/${ruta}`, cambio, administracion);
    expect(await editar(`persona/${cajero}`, { email: ` ${CORREO.toUpperCase()} ` })).toBe(409);
    expect(await editar(`usuario/${cajero}`, { nombre_usuario: CORREO })).toBe(409);
    const persona = await crearPersona(e);
    expect(await editar(`persona/${persona}`, { email: CORREO })).toBe(200);
    const alta = { id_persona: persona, nombre_usuario: unico('repetido'), roles: ['CAJERO'] };
    expect(await estado('post', 'personas/acceso', alta, administracion)).toBe(409);
    expect(await editar(`persona/${persona}`, { email: null })).toBe(200);
    expect(await estado('post', 'personas/acceso', alta, administracion)).toBe(201);
  });

  it('dos cambios simultáneos al mismo correo: solo uno vale', async () => {
    const [uno, otro] = [await crearUsuario(e, ['CAJERO']), await crearUsuario(e, ['CAJERO'])];
    const email = `${unico('mismo')}@example.invalid`;
    const estados = await Promise.all(
      [uno, otro].map((id) => estado('patch', `personas/persona/${id}`, { email }, administracion)),
    );
    expect(estados.sort()).toEqual([200, 409]);
  });
});

it('dos tutores con el mismo estudiante: cada uno ve sus clases, sus materias y su precio', async () => {
  const alumno = await crearEstudiante(e);
  const materias = await e.sql(
    'SELECT DISTINCT ON (nombre) id_tree, nombre FROM servicios_educativos.materia_tree LIMIT 2',
  );
  const tutores: Array<{ usuario: number; clase: number; precio: number; materia: string }> = [];
  for (const [i, precio] of [80, 120].entries()) {
    const { id_tutor: idTutor, id_aula: idAula } = await crearEscuela(e);
    const [ficha] = await e.sql('SELECT id_persona FROM persona.persona_tutor WHERE id_tutor = $1', [idTutor]);
    const [{ id_clase: clase }] = await e.sql(
      `INSERT INTO servicios_educativos.clase_por_hora (id_aula, id_estudiante, id_tutor, id_materia_tree, hora_llegada, motivo)
       VALUES ($1, $2, $3, $4, LOCALTIMESTAMP - interval '1 minute', 'APOYO') RETURNING id_clase`,
      [idAula, alumno, idTutor, materias[i].id_tree],
    );
    await e.sql(
      `INSERT INTO contabilidad.venta_clase_registro
         (fecha, id_estudiante, id_tutor, monto_total, monto_efectivo, situacion_base, estado_proceso, id_clase_por_hora)
       VALUES (CURRENT_DATE, $1, $2, $3, $3, 'PAGADO', 'REGISTRADO', $4)`,
      [alumno, idTutor, precio, clase],
    );
    const usuario = await crearUsuario(e, ['TUTOR_DOCENTE'], { idPersona: Number(ficha.id_persona) });
    tutores.push({ usuario, clase: Number(clase), precio, materia: materias[i].nombre });
  }
  for (const [mio, ajeno] of [tutores, [...tutores].reverse()]) {
    const opciones = { usuario: mio.usuario };
    const clases = await e.ok('get', `tutor/clases?id_estudiante=${alumno}`, undefined, opciones);
    expect(clases.map((fila: Fila) => Number(fila.id_clase))).toEqual([mio.clase]);
    const detalle = await e.ok('get', `tutor/estudiantes/${alumno}`, undefined, opciones);
    expect([detalle.materias, Number(detalle.precio_ultima_clase)]).toEqual([[mio.materia], mio.precio]);
    expect(await estado('get', `tutor/clases/${ajeno.clase}`, undefined, mio.usuario)).toBe(404);
    expect(await estado('put', `tutor/clases/${ajeno.clase}/cerrar`, {}, mio.usuario)).toBe(404);
  }
});

it('un carácter nulo en la búsqueda es un dato inválido, no una falla del sistema', async () => {
  expect(await estado('get', 'personas/selector?tipo=tutor&search=%00', undefined, administracion)).toBe(400);
  const cuerpo = { codigo: unico('N'), nombre: 'a\u0000b' };
  expect(await estado('post', 'infraestructura/sucursal', cuerpo, administracion)).toBe(400);
});

it('vaciar una tabla queda anotado', async () => {
  await e.sql('TRUNCATE administracion.registro_borrador');
  const [fila] = await e.sql('SELECT accion, tabla FROM seguridad.auditoria ORDER BY id_auditoria DESC LIMIT 1');
  expect(fila).toEqual({ accion: 'VACIAR', tabla: 'administracion.registro_borrador' });
});
