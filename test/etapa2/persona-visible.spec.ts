import { unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { crearFichaTutor, crearUsuario } from './personas';

jest.setTimeout(240000);

let e: Entorno;
const usuarios: Record<string, number> = {};

const FICHAS: Record<string, [ruta: string, ficha: Fila]> = {
  estudiante: [
    'personas/estudiante/registrar',
    { estudiante: { tipo: 'UNIVERSITARIO', carrera: 'Derecho', anio_ingreso: 2025 } },
  ],
  padre: ['personas/padre/registrar', { padre: {} }],
  tutor: [
    'personas/tutor/registrar',
    { tutor: { pago_por_hora: 40, nivel_experiencia: 'SENIOR', tipo_estudiante_especialidad: 'UNIVERSITARIO' } },
  ],
  empleado: ['administracion/empleado/registrar', { empleado: { fecha_ingreso: '2026-01-05' } }],
};

/** Alguien registrado, sin ninguna ficha, con datos fáciles de reconocer en una respuesta. */
async function crearReservada(): Promise<{ id: number; email: string }> {
  const email = `${unico('reservado')}@example.invalid`;
  const [{ id_persona }] = await e.sql(
    `INSERT INTO persona.persona (nombres, apellidos, telefono, fecha_nacimiento, email)
     VALUES ('Nombrereservado', 'Apellidoreservado', 'tel-reservado', '1991-02-03', $1) RETURNING id_persona`,
    [email],
  );
  return { id: Number(id_persona), email };
}
const RESERVADO = /reservado|1991-02-03/i;

async function crearConPermisos(nombre: string, permisos: string[]): Promise<number> {
  const codigo = unico('ROL').toUpperCase();
  await e.sql(`INSERT INTO seguridad.rol (codigo, nombre) VALUES ($1, $2)`, [codigo, nombre]);
  await e.sql(
    `INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
     SELECT r.id_rol, p.id_permiso FROM seguridad.rol r, seguridad.permiso p
      WHERE r.codigo = $1 AND p.codigo = ANY ($2::text[])`,
    [codigo, permisos],
  );
  return crearUsuario(e, [codigo]);
}

beforeAll(async () => {
  e = await crearEntorno('persona_visible', { permisosReales: true });
  for (const rol of ['COORDINADOR_ACADEMICO', 'DIRECTOR_ACADEMICO', 'ADMINISTRACION', 'DIRECCION', 'RRHH_ADMIN']) {
    usuarios[rol] = await crearUsuario(e, [rol]);
  }
  usuarios.SOLO_REGISTRA = await crearConPermisos('Solo registra', [
    'PERSONAS.ESTUDIANTE.REGISTRAR',
    'PERSONAS.PERSONA_PADRE.CREATE',
    'PERSONAS.TUTOR.REGISTRAR',
    'ADMINISTRACION.EMPLEADO.REGISTRAR',
    'PERSONAS.USUARIO.REGISTRAR',
  ]);
  usuarios.SOLO_EDITA = await crearConPermisos('Solo edita', [
    'PERSONAS.PERSONA_TUTOR.UPDATE',
    'PERSONAS.PERSONA.UPDATE',
  ]);
});
afterAll(() => e?.cerrar());

const alta = (tipo: string, rol: string, persona: Fila) => {
  const [ruta, ficha] = FICHAS[tipo];
  return e.llamar('post', ruta, { persona, ...ficha }, { usuario: usuarios[rol] });
};

describe('Alta de una persona ya registrada', () => {
  it.each([
    ['COORDINADOR_ACADEMICO', 'estudiante'],
    ['COORDINADOR_ACADEMICO', 'padre'],
    ['DIRECTOR_ACADEMICO', 'estudiante'],
    ['DIRECTOR_ACADEMICO', 'tutor'],
    ['SOLO_REGISTRA', 'estudiante'],
    ['SOLO_REGISTRA', 'padre'],
    ['SOLO_REGISTRA', 'tutor'],
    ['SOLO_REGISTRA', 'empleado'],
  ])('%s, %s: a quien no puede ver no lo usa, y responde como si no existiera', async (rol, tipo) => {
    const { id } = await crearReservada();
    const [ajena, inexistente] = [
      await alta(tipo, rol, { id_persona: id }),
      await alta(tipo, rol, { id_persona: 999999999 }),
    ];
    for (const { status, body } of [ajena, inexistente]) {
      expect([status, body.error?.code, body.error?.field]).toEqual([422, 'REFERENCIA_INEXISTENTE', 'id_persona']);
    }
    expect(ajena.body.message).toBe(inexistente.body.message);
    expect(JSON.stringify(ajena.body)).not.toMatch(RESERVADO);
    const [{ n }] = await e.sql(
      `SELECT (SELECT COUNT(*) FROM persona.persona_estudiante WHERE id_persona = $1)
            + (SELECT COUNT(*) FROM persona.persona_padre WHERE id_persona = $1)
            + (SELECT COUNT(*) FROM persona.persona_tutor WHERE id_persona = $1)
            + (SELECT COUNT(*) FROM administracion.empleado WHERE id_persona = $1) AS n`,
      [id],
    );
    expect(Number(n)).toBe(0);
  });

  it.each([
    ['ADMINISTRACION', 'estudiante'],
    ['ADMINISTRACION', 'padre'],
    ['ADMINISTRACION', 'tutor'],
    ['ADMINISTRACION', 'empleado'],
    ['DIRECCION', 'estudiante'],
    ['DIRECCION', 'tutor'],
    ['RRHH_ADMIN', 'empleado'],
  ])('%s, %s: quien ve a todas las personas registra y recibe la ficha', async (rol, tipo) => {
    const { id, email } = await crearReservada();
    const { status, body } = await alta(tipo, rol, { id_persona: id });
    expect(status).toBe(201);
    expect(body.data.persona).toMatchObject({ id_persona: String(id), telefono: 'tel-reservado', email });
    expect(body.data.persona).toHaveProperty('fecha_registro');
    expect(body.data.warnings).toEqual([]);
  });

  it('coordinación usa a un padre que ya ve, y recibe lo mismo que en su ficha', async () => {
    const { id, email } = await crearReservada();
    await e.sql('INSERT INTO persona.persona_padre (id_persona) VALUES ($1)', [id]);
    const { status, body } = await alta('estudiante', 'COORDINADOR_ACADEMICO', { id_persona: id });
    expect(status).toBe(201);
    expect(Object.keys(body.data.persona).sort()).toEqual(
      ['apellidos', 'email', 'estado_registro', 'fecha_nacimiento', 'id_persona', 'nombres', 'telefono'].sort(),
    );
    expect(body.data.persona.email).toBe(email);
    // Tener esa ficha no basta: hace falta el permiso que la abre.
    const { id: otra } = await crearReservada();
    await e.sql('INSERT INTO persona.persona_padre (id_persona) VALUES ($1)', [otra]);
    expect((await alta('estudiante', 'SOLO_REGISTRA', { id_persona: otra })).status).toBe(422);
  });

  it('una persona nueva se registra como siempre', async () => {
    for (const tipo of Object.keys(FICHAS)) {
      const { status, body } = await alta(tipo, 'SOLO_REGISTRA', { nombres: 'Nueva', telefono: '123' });
      expect([tipo, status, body.data.persona.nombres, body.data.persona.telefono]).toEqual([
        tipo,
        201,
        'Nueva',
        '123',
      ]);
    }
  });
});

describe('Correo que ya usa otra persona', () => {
  it('da el número solo a quien puede ver a esa persona', async () => {
    const { id, email } = await crearReservada();
    const [aviso] = (await alta('estudiante', 'COORDINADOR_ACADEMICO', { nombres: 'Uno', email })).body.data.warnings;
    expect(aviso).toContain('otra persona registrada');
    expect(aviso).not.toMatch(/\d/);
    const [visto] = (await alta('padre', 'ADMINISTRACION', { nombres: 'Dos', email })).body.data.warnings;
    expect(visto).toContain(String(id));
    // Coordinación ve al estudiante «Uno» y al padre «Dos», pero no a la primera persona.
    const [mezcla] = (await alta('padre', 'COORDINADOR_ACADEMICO', { nombres: 'Tres', email })).body.data.warnings;
    expect(mezcla).toMatch(/las personas \d+, \d+ y otras/);
    expect(mezcla.match(/\d+/g)).not.toContain(String(id));
  });

  it('en una cuenta nueva, igual', async () => {
    const { id, email } = await crearReservada();
    const crear = (rol: string) =>
      e.llamar(
        'post',
        'personas/usuario/registrar',
        { persona: { nombres: 'Otra', email }, usuario: { nombre_usuario: unico('cuenta') } },
        { usuario: usuarios[rol] },
      );
    const [sinVer, viendo] = [await crear('SOLO_REGISTRA'), await crear('ADMINISTRACION')];
    for (const { status, body } of [sinVer, viendo]) expect([status, body.error.code]).toEqual([409, 'YA_EXISTE']);
    expect(sinVer.body.message).not.toMatch(/\d/);
    expect(viendo.body.message).toContain(String(id));
  });
});

describe('Dar acceso', () => {
  const pedir = (ruta: string, cuerpo: Fila, rol: string) => e.llamar('post', ruta, cuerpo, { usuario: usuarios[rol] });

  it('a quien no puede ver, no; a un tutor sin acceso, sí', async () => {
    const { id } = await crearReservada();
    const nombre_usuario = unico('acceso');
    const usuario = { nombre_usuario };
    for (const [ruta, cuerpo] of [
      ['personas/acceso', { id_persona: id, nombre_usuario, roles: ['PADRE_PORTAL'] }],
      ['personas/usuario/registrar', { persona: { id_persona: id }, usuario }],
    ] as Array<[string, Fila]>) {
      const { status, body } = await pedir(ruta, cuerpo, 'SOLO_REGISTRA');
      expect([ruta, status, body.error?.field]).toEqual([ruta, 422, 'id_persona']);
      expect(JSON.stringify(body)).not.toMatch(RESERVADO);
    }
    const suyo = await pedir('personas/usuario/registrar', { persona: { id_persona: id }, usuario }, 'ADMINISTRACION');
    expect([suyo.status, suyo.body.data.persona.telefono]).toEqual([201, 'tel-reservado']);

    // Los candidatos ya los muestra esta función: llegan hasta el control de los roles.
    const { id: tutor } = await crearReservada();
    const id_tutor = await crearFichaTutor(e, tutor);
    for (const ficha of [{ id_tutor }, { id_persona: tutor }]) {
      const { status, body } = await pedir(
        'personas/acceso',
        { ...ficha, nombre_usuario: unico('tutor'), roles: ['TUTOR_DOCENTE'] },
        'SOLO_REGISTRA',
      );
      expect([status, body.error.code]).toEqual([403, 'SIN_PERMISO']);
    }
    const dado = await pedir('personas/acceso', { id_tutor, nombre_usuario: unico('tutor') }, 'ADMINISTRACION');
    expect(dado.status).toBe(201);
  });

  it('el usuario que ya tiene lo sabe solo quien ve las cuentas', async () => {
    const { id } = await crearReservada();
    await crearFichaTutor(e, id);
    await crearUsuario(e, [], { idPersona: id });
    const [{ nombre_usuario }] = await e.sql(
      'SELECT nombre_usuario FROM persona.persona_usuario WHERE id_persona = $1',
      [id],
    );
    const repetir = (rol: string) =>
      pedir('personas/acceso', { id_persona: id, nombre_usuario: unico('otro'), roles: ['TUTOR_DOCENTE'] }, rol);
    const [sinVer, viendo] = [await repetir('SOLO_REGISTRA'), await repetir('ADMINISTRACION')];
    for (const { status, body } of [sinVer, viendo]) {
      expect([status, body.error.code]).toEqual([409, 'YA_TIENE_ACCESO']);
    }
    expect(sinVer.body.message).not.toContain(nombre_usuario);
    expect(viendo.body.message).toContain(nombre_usuario);
  });
});

describe('Editar', () => {
  it('sin permiso de lectura devuelve solo lo enviado; con él, la ficha completa', async () => {
    const { id } = await crearReservada();
    const id_tutor = await crearFichaTutor(e, id);
    const usuario = { usuario: usuarios.SOLO_EDITA };
    const cambio = { pago_por_hora: 51 };
    const uno = await e.ok('patch', `personas/tutor/${id_tutor}`, cambio, usuario);
    expect(Object.keys(uno).sort()).toEqual(['id_tutor', 'pago_por_hora']);
    const lote = await e.ok('patch', 'personas/tutor/batch', { items: [{ id_tutor, ...cambio }] }, usuario);
    expect(lote).toEqual([uno]);
    const persona = await e.ok('patch', `personas/persona/${id}`, { apellidos: 'Cambiado' }, usuario);
    expect(persona).toEqual({ id_persona: String(id), apellidos: 'Cambiado' });

    const { status, body } = await e.llamar(
      'patch',
      `personas/tutor/${id_tutor}`,
      { ...cambio, nombre_completo: '', fecha_registro: null },
      usuario,
    );
    expect([200, 400, 422]).toContain(status);
    expect(JSON.stringify(body)).not.toMatch(RESERVADO);

    const completa = await e.ok('patch', `personas/tutor/${id_tutor}`, cambio, { usuario: usuarios.ADMINISTRACION });
    expect(completa).toMatchObject({ id_persona: String(id), telefono: 'tel-reservado', nivel_experiencia: 'SENIOR' });
  });
});
