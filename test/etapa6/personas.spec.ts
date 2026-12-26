import { randomUUID } from 'crypto';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { unico } from '../etapa1/datos';
import { crearUsuario } from '../etapa2/personas';

jest.setTimeout(240000);

let e: Entorno;
const usuarios: Record<string, number> = {};
const COLEGIAL = { tipo: 'COLEGIAL', nivel_actual: 'SECUNDARIA', curso_actual: 'SEXTO', turno_actual: 'TARDE' };

beforeAll(async () => {
  e = await crearEntorno('registros_personas', { permisosReales: true });
  for (const rol of ['ADMINISTRACION', 'DIRECCION', 'COORDINADOR_ACADEMICO', 'DIRECTOR_ACADEMICO', 'CAJERO']) {
    usuarios[rol] = await crearUsuario(e, [rol]);
  }
});
afterAll(() => e?.cerrar());

const enviar = (tarea: string, cuerpo: Fila, rol = 'ADMINISTRACION', clave: string = randomUUID()) =>
  e.llamar('post', `registros/${tarea}`, cuerpo, { usuario: usuarios[rol], clave });
const contar = async (tabla: string) => Number((await e.sql(`SELECT count(*) AS n FROM ${tabla}`))[0].n);
const foto = async () =>
  Promise.all(
    [
      'persona.persona',
      'persona.persona_estudiante',
      'persona.persona_padre',
      'persona.persona_tutor',
      'persona.persona_usuario',
      'persona.estudiante_padre',
      'persona.unidad_educativa',
      'administracion.empleado',
      'contabilidad.cuenta',
    ].map(contar),
  );
const familia = (cambios: Fila = {}): Fila => ({
  persona: { nombres: unico('Ana'), apellidos: 'Prueba' },
  estudiante: COLEGIAL,
  responsables: [{ nombres: unico('Rosa'), apellidos: 'Prueba', telefono: unico('70000') }],
  ...cambios,
});

describe('Estudiante con su responsable', () => {
  it('coordinación registra todo junto y el código lo pone el sistema', async () => {
    const colegio = unico('Colegio Inventado');
    const { status, body } = await enviar(
      'estudiante',
      familia({ estudiante: { ...COLEGIAL, unidad_educativa: { nombre: colegio, categoria: 'fiscal' } } }),
      'COORDINADOR_ACADEMICO',
    );
    expect(status).toBe(201);
    expect(body.data.codigo_estudiante).toBeTruthy();
    const [fila] = await e.sql(
      `SELECT u.nombre, count(ep.*)::int AS responsables FROM persona.persona_estudiante s
         JOIN persona.unidad_educativa u USING (id_unidad_educativa)
         JOIN persona.estudiante_padre ep ON ep.id_estudiante = s.id_persona WHERE s.id_persona = $1 GROUP BY 1`,
      [body.data.id_persona],
    );
    expect(fila).toEqual({ nombre: colegio, responsables: 1 });
  });

  it('si falla el responsable no queda nada, y reintentar con la misma clave funciona', async () => {
    const antes = await foto();
    const clave = randomUUID();
    const datos = familia();
    const malo = { ...datos, responsables: [...datos.responsables, { nombres: 'Sin teléfono' }] };
    const { status, body } = await enviar('estudiante', malo, 'ADMINISTRACION', clave);
    expect([status, body.error.field]).toEqual([400, 'responsables.1.telefono']);
    expect(await foto()).toEqual(antes);
    expect((await enviar('estudiante', datos, 'ADMINISTRACION', clave)).status).toBe(201);
  });

  it('doble envío: el mismo resultado y una sola familia', async () => {
    const clave = randomUUID();
    const datos = familia();
    const antes = await contar('persona.persona');
    const envios = await Promise.all([1, 2, 3].map(() => enviar('estudiante', datos, 'ADMINISTRACION', clave)));
    expect(new Set(envios.map(({ body }) => body.data.id_persona)).size).toBe(1);
    expect(await contar('persona.persona')).toBe(antes + 2);
  });

  it('avisa si la persona ya existe, aun con dos personas registrándola a la vez', async () => {
    const datos = familia({ persona: { nombres: unico('Íñigo'), apellidos: 'Muñoz' }, responsables: [] });
    const envios = await Promise.all([1, 2].map(() => enviar('estudiante', datos)));
    expect(envios.map(({ status }) => status).sort()).toEqual([201, 409]);
    const sinTilde = {
      ...datos,
      persona: { nombres: datos.persona.nombres.replace('Íñ', 'IN').toUpperCase(), apellidos: 'munoz' },
    };
    const { status, body } = await enviar('estudiante', sinTilde);
    expect([status, body.error.code, body.error.field]).toEqual([409, 'PERSONA_PARECIDA', 'persona.nombres']);
    const confirmada = { ...sinTilde, persona: { ...sinTilde.persona, es_otra_persona: true } };
    expect((await enviar('estudiante', confirmada)).status).toBe(201);
  });

  it('un hermano usa al mismo responsable sin duplicarlo', async () => {
    const primera = (await enviar('estudiante', familia())).body.data;
    const responsables = [{ id_persona: primera.responsables[0].id_persona }];
    const segunda = (await enviar('estudiante', familia({ responsables }))).body.data;
    expect(segunda.responsables[0].id_padre).toBe(primera.responsables[0].id_padre);
  });

  it('agrega un responsable a quien ya es estudiante; repetirlo no crea otro vínculo', async () => {
    const alumno = (await enviar('estudiante', familia({ responsables: [] }))).body.data;
    const nuevo = { id_estudiante: alumno.id_persona, responsables: familia().responsables };
    const { status, body } = await enviar('responsable', nuevo, 'COORDINADOR_ACADEMICO');
    expect(status).toBe(201);
    const otraVez = { ...nuevo, responsables: [{ id_persona: body.data.responsables[0].id_persona }] };
    expect((await enviar('responsable', otraVez)).status).toBe(201);
    const vinculos = await e.sql(`SELECT 1 FROM persona.estudiante_padre WHERE id_estudiante = $1`, [
      alumno.id_persona,
    ]);
    expect(vinculos).toHaveLength(1);
  });

  it('quien ya es estudiante no se registra otra vez', async () => {
    const alumno = (await enviar('estudiante', familia())).body.data;
    const { status, body } = await enviar('estudiante', familia({ persona: { id_persona: alumno.id_persona } }));
    expect([status, body.error.code]).toEqual([409, 'YA_EXISTE']);
  });
});

describe('Personas parecidas', () => {
  const buscar = (query: string, rol: string) =>
    e.llamar('get', `registros/personas-parecidas?${query}`, undefined, { usuario: usuarios[rol] });

  it('encuentra por nombre incompleto o teléfono y dice qué es en el centro', async () => {
    const telefono = `7${String(Date.now()).slice(-7)}`;
    const nombres = unico('Lucero');
    await enviar('estudiante', familia({ persona: { nombres, apellidos: 'Vaca Roca', telefono } }));
    for (const query of [`nombres=${nombres}&apellidos=vaca`, `nombres=Otra&telefono=%2B591${telefono}`]) {
      const { body } = await buscar(query, 'COORDINADOR_ACADEMICO');
      expect(body.data).toHaveLength(1);
      expect(body.data[0]).toMatchObject({ telefono, es: ['estudiante'] });
    }
  });

  it('coordinación no se entera de quien no puede ver, y cajero no consulta', async () => {
    const nombres = unico('Reservada');
    await enviar('personal', await empleado({ nombres }));
    expect((await buscar(`nombres=${nombres}`, 'COORDINADOR_ACADEMICO')).body.data).toEqual([]);
    expect((await buscar(`nombres=${nombres}`, 'ADMINISTRACION')).body.data[0].es).toEqual(['personal']);
    expect((await buscar(`nombres=${nombres}`, 'CAJERO')).status).toBe(403);
  });
});

const tutor = (cambios: Fila = {}): Fila => ({
  persona: { nombres: unico('Tutor'), apellidos: 'Prueba' },
  tutor: { tipo_estudiante_especialidad: 'UNIVERSITARIO' },
  ...cambios,
});

describe('Tutor con su acceso', () => {
  it('nace con su acceso; la clave se ve una sola vez y no queda guardada', async () => {
    const clave = randomUUID();
    const datos = tutor({ acceso: { nombre_usuario: unico('tutor') } });
    const primera = await enviar('tutor', datos, 'ADMINISTRACION', clave);
    expect(primera.status).toBe(201);
    const temporal = primera.body.data.acceso.clave_temporal;
    expect(temporal).toBeTruthy();
    expect(Number(primera.body.data.pago_por_hora)).toBe(25);
    const repetida = await enviar('tutor', datos, 'ADMINISTRACION', clave);
    expect(repetida.body.data).toMatchObject({ id_tutor: primera.body.data.id_tutor, acceso: datos.acceso });
    expect(repetida.body.data.acceso.clave_temporal).toBeUndefined();
    const guardada = await e.sql(`SELECT respuesta::text FROM infraestructura.operacion_idempotente WHERE clave = $1`, [
      clave,
    ]);
    expect(guardada[0].respuesta).not.toContain(temporal);
    const roles = await e.sql(
      `SELECT r.codigo FROM seguridad.usuario_rol JOIN seguridad.rol r USING (id_rol) WHERE id_persona = $1`,
      [primera.body.data.id_persona],
    );
    expect(roles).toEqual([{ codigo: 'TUTOR_DOCENTE' }]);
  });

  it('si el usuario ya está ocupado no queda un tutor a medias', async () => {
    const acceso = { nombre_usuario: unico('ocupado') };
    await enviar('tutor', tutor({ acceso }));
    const antes = await foto();
    expect((await enviar('tutor', tutor({ acceso }))).status).toBe(409);
    expect(await foto()).toEqual(antes);
  });

  it('dirección académica registra tutores, pero sin darles acceso', async () => {
    const antes = await foto();
    const conAcceso = tutor({ acceso: { nombre_usuario: unico('tutor') } });
    const { status, body } = await enviar('tutor', conAcceso, 'DIRECTOR_ACADEMICO');
    expect([status, body.error.code]).toEqual([403, 'SIN_PERMISO']);
    expect(await foto()).toEqual(antes);
    expect((await enviar('tutor', tutor(), 'DIRECTOR_ACADEMICO')).status).toBe(201);
    expect((await enviar('tutor', tutor(), 'COORDINADOR_ACADEMICO')).status).toBe(403);
  });
});

async function empleado(persona: Fila = { nombres: unico('Empleado') }, sueldo: Fila = {}): Promise<Fila> {
  const [{ id_posicion }] = await e.sql(`SELECT id_posicion FROM administracion.posicion WHERE codigo = 'CAJERO'`);
  return { persona, empleado: { fecha_ingreso: '2026-02-01' }, sueldo: { id_posicion, monto: '2500.50', ...sueldo } };
}

describe('Personal con su sueldo', () => {
  it('guarda la ficha y el sueldo vigente desde que entra', async () => {
    const { status, body } = await enviar('personal', await empleado(), 'DIRECCION');
    expect(status).toBe(201);
    const [pago] = await e.sql(
      `SELECT tipo_esquema_pago AS forma, sueldo_mensual, pago_por_hora, vigente_desde
         FROM administracion.empleado_posicion_pago WHERE id_empleado = $1`,
      [body.data.id_empleado],
    );
    expect(pago).toEqual({
      forma: 'SUELDO',
      sueldo_mensual: '2500.50',
      pago_por_hora: null,
      vigente_desde: '2026-02-01',
    });
  });

  it('un cargo que no existe no deja a la persona suelta', async () => {
    const antes = await foto();
    const { status, body } = await enviar('personal', await empleado(undefined, { id_posicion: '999999' }));
    expect([status, body.error.field]).toEqual([422, 'sueldo.id_posicion']);
    expect(await foto()).toEqual(antes);
    expect((await enviar('personal', await empleado(), 'COORDINADOR_ACADEMICO')).status).toBe(403);
  });
});

it('cada parte queda en la auditoría a nombre de quien la hizo', async () => {
  const antes = Number((await e.sql(`SELECT COALESCE(max(id_auditoria), 0) AS n FROM seguridad.auditoria`))[0].n);
  await enviar('estudiante', familia(), 'COORDINADOR_ACADEMICO');
  const filas = await e.sql(
    `SELECT DISTINCT tabla, id_usuario::int AS quien FROM seguridad.auditoria
      WHERE id_auditoria > $1 AND tabla LIKE 'persona.%' ORDER BY 1`,
    [antes],
  );
  const quien = usuarios.COORDINADOR_ACADEMICO;
  expect(filas).toEqual(
    ['estudiante_padre', 'persona', 'persona_estudiante', 'persona_padre'].map((tabla) => ({
      tabla: `persona.${tabla}`,
      quien,
    })),
  );
});
