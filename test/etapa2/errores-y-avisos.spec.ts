import { crearPersona, unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { crearUsuario } from './personas';

jest.setTimeout(180000);

let e: Entorno;
let direccion: number;
let general: number;

beforeAll(async () => {
  e = await crearEntorno('errores_avisos', { permisosReales: true });
  direccion = await crearUsuario(e, ['DIRECCION']);
  general = await crearUsuario(e, ['ADMIN_GENERAL']);
});
afterAll(() => e?.cerrar());

describe('Usuario con formato inválido', () => {
  it.each(['ab', 'con espacio', 'peña', 'correo@example.invalid', 'x'.repeat(81)])('«%s»', async (nombre) => {
    const id = await crearPersona(e);
    const altas: Array<[string, object]> = [
      ['personas/acceso', { id_persona: id, nombre_usuario: nombre, roles: ['CAJERO'] }],
      [
        'personas/usuario/registrar',
        { persona: { id_persona: id }, usuario: { nombre_usuario: nombre }, roles: ['CAJERO'] },
      ],
    ];
    for (const [ruta, cuerpo] of altas) {
      const { status, body } = await e.llamar('post', ruta, cuerpo, { usuario: general });
      expect([ruta, status, body.error.code, body.error.field]).toEqual([ruta, 400, 'DATO_INVALIDO', 'nombre_usuario']);
      expect(body.message).toBe('El nombre de usuario lleva de 3 a 80 letras sin tilde, números, puntos o guiones.');
    }
    expect(await e.sql('SELECT 1 FROM persona.persona_usuario WHERE id_persona = $1', [id])).toEqual([]);
  });
});

it('un cuerpo mal formado dice todos los campos que fallan', async () => {
  const { status, body } = await e.llamar(
    'post',
    'personas/acceso',
    { id_tutor: 'x', nombre_usuario: 'a' },
    { usuario: direccion },
  );
  expect([status, body.error]).toEqual([
    400,
    { code: 'DATO_INVALIDO', field: 'id_tutor', fields: ['id_tutor', 'nombre_usuario'], index: null },
  ]);
});

describe('Registrar a alguien con el correo de otra persona', () => {
  const FICHAS: Array<[string, Fila]> = [
    [
      'personas/estudiante/registrar',
      { estudiante: { tipo: 'UNIVERSITARIO', carrera: 'Derecho', anio_ingreso: 2025 } },
    ],
    ['personas/padre/registrar', { padre: {} }],
    [
      'personas/tutor/registrar',
      { tutor: { pago_por_hora: 40, nivel_experiencia: 'SENIOR', tipo_estudiante_especialidad: 'UNIVERSITARIO' } },
    ],
    ['administracion/empleado/registrar', { empleado: { fecha_ingreso: '2026-01-05' } }],
  ];

  it.each(FICHAS)('%s: se acepta y avisa de quién es, sin decir su nombre', async (ruta, ficha) => {
    const email = `${unico('familia')}@example.invalid`;
    const alta = (correo?: string) =>
      e.ok(
        'post',
        ruta,
        { persona: { nombres: 'Reservado', apellidos: 'Familia', email: correo }, ...ficha },
        { usuario: direccion },
      );
    const primera = await alta(email);
    expect(primera.warnings).toEqual([]);
    const segunda = await alta(`  ${email.toUpperCase()} `);
    expect(segunda.warnings).toEqual([expect.stringContaining(`la persona ${primera.persona.id_persona}.`)]);
    expect(segunda.warnings[0]).not.toMatch(/Reservado|example/);
    expect(segunda.persona.id_persona).not.toBe(primera.persona.id_persona);
    expect((await alta()).warnings).toEqual([]);
  });

  it('una cuenta no: con el correo también se entra', async () => {
    const email = `${unico('cuenta')}@example.invalid`;
    const id = await crearPersona(e);
    await e.sql('UPDATE persona.persona SET email = $2 WHERE id_persona = $1', [id, email]);
    const { status, body } = await e.llamar(
      'post',
      'personas/usuario/registrar',
      { persona: { nombres: 'Otra', email }, usuario: { nombre_usuario: unico('otra') }, roles: ['CAJERO'] },
      { usuario: general },
    );
    expect([status, body.error.code, body.error.field]).toEqual([409, 'YA_EXISTE', 'email']);
  });
});
