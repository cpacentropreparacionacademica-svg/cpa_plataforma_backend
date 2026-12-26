import { crearEntorno, Entorno, Fila } from './entorno';
import { crearEscuela, crearEstudiante, crearPersona, unico } from './datos';

jest.setTimeout(240000);

const PARTE = 'contabilidad/venta-clase/registrar-batch';
const UNA = 'contabilidad/venta-clase/registrar';
const CLASE = 'servicios_educativos/clase-por-hora';
const FECHA = '2026-07-10';
const REACTIVAR = { estado_operativo: 'CERRADA', estado_registro: 'Activo' };
let e: Entorno;
let escuela: Awaited<ReturnType<typeof crearEscuela>>;

beforeAll(async () => {
  e = await crearEntorno('repetida');
  escuela = await crearEscuela(e);
});
afterAll(() => e?.cerrar());

const fila = (id_estudiante: number, desde = '19:00', hasta = '20:30', extra: Fila = {}) => ({
  hora_ingreso: desde,
  hora_salida: hasta,
  id_estudiante,
  id_tutor: escuela.id_tutor,
  id_aula: escuela.id_aula,
  id_materia_tree: escuela.id_materia_tree,
  motivo_clase: 'APOYO',
  efectivo: 100,
  precio_unitario: 100,
  ...extra,
});
const enviar = (...items: Fila[]) => e.llamar('post', PARTE, { fecha: FECHA, items });
const registrar = async (...items: Fila[]) =>
  (await e.ok('post', PARTE, { fecha: FECHA, items })).registros.map((r: Fila) => r.transaccion.id_transaccion);
const cobros = async (alumno: number) =>
  Number(
    (
      await e.sql(
        `SELECT count(*) AS n FROM contabilidad.transaccion_venta
          WHERE id_cliente = $1 AND estado_documento = 'CONTABILIZADO'`,
        [alumno],
      )
    )[0].n,
  );
const crearClase = (id_estudiante: number, desde: string, hasta: string) =>
  e.ok('post', CLASE, {
    ...{ id_estudiante, id_tutor: escuela.id_tutor, id_aula: escuela.id_aula, motivo: 'APOYO' },
    id_materia_tree: escuela.id_materia_tree,
    hora_llegada: `${FECHA}T${desde}`,
    hora_salida: `${FECHA}T${hasta}`,
    estado_operativo: 'CERRADA',
  });
const otroTutor = async () =>
  Number(
    (
      await e.sql(
        `INSERT INTO persona.persona_tutor (id_persona, pago_por_hora, nivel_experiencia, tipo_estudiante_especialidad)
         VALUES ($1, 45, 'SENIOR', 'UNIVERSITARIO') RETURNING id_tutor`,
        [await crearPersona(e, 'Tutor')],
      )
    )[0].id_tutor,
  );

describe('La misma clase en dos partes', () => {
  it('seguidos: el segundo responde 409 y no deja clase ni cobro', async () => {
    const alumno = await crearEstudiante(e);
    await registrar(fila(alumno));
    const segundo = await enviar(fila(alumno));
    expect([segundo.status, segundo.body.error]).toEqual([
      409,
      expect.objectContaining({ code: 'CLASE_YA_COBRADA', field: 'hora_ingreso', index: 0 }),
    ]);
    expect(segundo.body.message).toMatch(/ya fue cobrada.*10\/07\/2026 de 19:00 a 20:30/);
    expect(await cobros(alumno)).toBe(1);
    const [{ n }] = await e.sql(
      `SELECT count(*)::int AS n FROM servicios_educativos.clase_por_hora WHERE id_estudiante = $1`,
      [alumno],
    );
    expect(n).toBe(1);
  });

  it('simultáneos, por las dos rutas y con claves distintas: entra uno', async () => {
    const alumno = await crearEstudiante(e);
    const respuestas = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2
          ? e.llamar('post', PARTE, { fecha: FECHA, items: [fila(alumno)] }, { clave: unico('parte') })
          : e.llamar('post', UNA, { fecha: FECHA, ...fila(alumno) }, { clave: unico('una') }),
      ),
    );
    expect(respuestas.filter((r) => r.status === 201)).toHaveLength(1);
    const rechazos = respuestas.filter((r) => r.status !== 201).map((r) => `${r.status} ${r.body.error.code}`);
    expect(new Set(rechazos)).toEqual(new Set(['409 CLASE_YA_COBRADA']));
    expect(await cobros(alumno)).toBe(1);
  });

  it('dos partes a la vez con los mismos alumnos en orden inverso no se traban ni cobran doble', async () => {
    const alumnos = await Promise.all(Array.from({ length: 8 }, () => crearEstudiante(e)));
    const filas = alumnos.map((alumno) => fila(alumno));
    const respuestas = await Promise.all(
      Array.from({ length: 6 }, (_, i) => enviar(...(i % 2 ? [...filas].reverse() : filas))),
    );
    expect(respuestas.map((r) => `${r.status} ${r.body.error?.code ?? ''}`).sort()).toEqual([
      '201 ',
      ...Array(5).fill('409 CLASE_YA_COBRADA'),
    ]);
    for (const alumno of alumnos) expect(await cobros(alumno)).toBe(1);
  });

  it('repetida dentro del mismo parte: señala la fila y no guarda ninguna', async () => {
    const alumno = await crearEstudiante(e);
    const respuesta = await enviar(fila(alumno), fila(alumno));
    expect([respuesta.status, respuesta.body.error.code, respuesta.body.error.index]).toEqual([
      409,
      'CLASE_YA_COBRADA',
      1,
    ]);
    expect(await cobros(alumno)).toBe(0);
  });
});

describe('Qué es la misma clase', () => {
  it.each([
    ['empieza antes', '18:30', '19:30', 409],
    ['queda dentro', '19:30', '20:00', 409],
    ['la contiene', '18:00', '22:00', 409],
    ['termina cuando la otra empieza', '18:00', '19:00', 201],
    ['empieza cuando la otra termina', '20:30', '21:30', 201],
  ])('otra que %s (%s a %s) responde %i', async (_caso, desde, hasta, estado) => {
    const alumno = await crearEstudiante(e);
    await registrar(fila(alumno));
    expect((await enviar(fila(alumno, desde, hasta))).status).toBe(estado);
  });

  it('otro alumno del grupo, otro tutor u otro día son clases distintas', async () => {
    const alumno = await crearEstudiante(e);
    await registrar(fila(alumno), fila(await crearEstudiante(e)));
    await registrar(fila(alumno, '19:00', '20:30', { id_tutor: await otroTutor() }));
    await e.ok('post', PARTE, { fecha: '2026-07-11', items: [fila(alumno)] });
  });

  it('una clase anulada no cuenta: se vuelve a cobrar', async () => {
    const alumno = await crearEstudiante(e);
    const [venta] = await registrar(fila(alumno));
    await e.ok('post', `contabilidad/venta/${venta}/anular`, { motivo: 'Hora equivocada' });
    await registrar(fila(alumno));
    expect((await enviar(fila(alumno))).status).toBe(409);
  });
});

describe('Clases creadas antes del parte', () => {
  it('cobrada por vínculo, el parte no la cobra de nuevo', async () => {
    const alumno = await crearEstudiante(e);
    const clase = await crearClase(alumno, '15:00', '16:00');
    await registrar(fila(alumno, '15:00', '16:00', { id_clase_por_hora: clase.id_clase }));
    const otra = await enviar(fila(alumno, '15:00', '16:00'));
    expect([otra.status, otra.body.error.code]).toEqual([409, 'CLASE_YA_COBRADA']);
  });

  it('mover una clase cobrada encima de otra cobrada se rechaza, también a la vez', async () => {
    const alumno = await crearEstudiante(e);
    await registrar(fila(alumno, '08:00', '09:00'), fila(alumno, '10:00', '11:00'));
    const clases = await e.sql(
      `SELECT id_clase FROM servicios_educativos.clase_por_hora WHERE id_estudiante = $1 ORDER BY hora_llegada`,
      [alumno],
    );
    const mover = (indice: number, desde: string, hasta: string) =>
      e.llamar('patch', `${CLASE}/${clases[indice].id_clase}`, {
        hora_llegada: `${FECHA}T${desde}`,
        hora_salida: `${FECHA}T${hasta}`,
      });
    const encima = await mover(1, '08:30', '09:30');
    expect([encima.status, encima.body.error.code]).toEqual([409, 'CLASE_YA_COBRADA']);
    // Cada una, sola, cabe en las 14:00; las dos a la vez no.
    const juntas = await Promise.all([mover(0, '14:00', '15:00'), mover(1, '14:30', '15:30')]);
    expect(juntas.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it('la regla la pone la base: con SQL directo tampoco se cobra dos veces', async () => {
    const [alumno, otro] = [await crearEstudiante(e), await crearEstudiante(e)];
    await registrar(fila(alumno));
    // La clase es de otro alumno del grupo: la única defensa es la regla de la venta.
    const clase = await crearClase(otro, '19:00', '20:30');
    const vender = (id_clase: number | null, cliente: number) =>
      e.sql(
        `WITH t AS (INSERT INTO contabilidad.transaccion (tipo_transaccion, fecha_transaccion)
                    VALUES ('VENTA', '${FECHA}') RETURNING id_transaccion)
         INSERT INTO contabilidad.transaccion_venta
           (id_transaccion, fecha_venta, id_clase_por_hora, id_producto_educativo, id_cliente, cantidad_total,
            monto_subtotal, monto_total, monto_efectivo)
         SELECT id_transaccion, '${FECHA}', $1, (SELECT min(id_producto_educativo) FROM servicios_educativos.producto_educativo),
                $2, 1, 100, 100, 100 FROM t RETURNING id_transaccion`,
        [id_clase, cliente],
      );
    await expect(vender(clase.id_clase, alumno)).rejects.toThrow(/ya fue cobrada/);
    // Tampoco dando un rodeo: vender sin clase y ponérsela después.
    const [{ id_transaccion }] = await vender(null, alumno);
    await expect(
      e.sql(`UPDATE contabilidad.transaccion_venta SET id_clase_por_hora = $1 WHERE id_transaccion = $2`, [
        clase.id_clase,
        id_transaccion,
      ]),
    ).rejects.toThrow(/ya fue cobrada/);
  });

  it('una clase anulada o dada de baja no se cobra, ni a la vez que se anula', async () => {
    for (const baja of [{ estado_registro: 'Inactivo' }, { estado_operativo: 'ANULADA' }]) {
      const alumno = await crearEstudiante(e);
      const clase = await crearClase(alumno, '15:00', '16:00');
      await e.ok('patch', `${CLASE}/${clase.id_clase}`, baja);
      const cobro = await enviar(fila(alumno, '15:00', '16:00', { id_clase_por_hora: clase.id_clase }));
      expect([cobro.status, cobro.body.error.field]).toEqual([409, 'id_clase_por_hora']);
      await registrar(fila(alumno, '15:00', '16:00'));
      expect((await e.llamar('patch', `${CLASE}/${clase.id_clase}`, REACTIVAR)).status).toBe(409);
      expect(await cobros(alumno)).toBe(1);
    }
    for (let i = 0; i < 10; i += 1) {
      const alumno = await crearEstudiante(e);
      const clase = await crearClase(alumno, '15:00', '16:00');
      const [cobro, anulacion] = await Promise.all([
        enviar(fila(alumno, '15:00', '16:00', { id_clase_por_hora: clase.id_clase })),
        e.llamar('patch', `${CLASE}/${clase.id_clase}`, { estado_operativo: 'ANULADA' }),
      ]);
      expect([cobro.status, anulacion.status].sort()).not.toEqual([200, 201]);
    }
  });
});

describe('Aula y tutor de una clase', () => {
  it('una clase por hora solo se dicta en un aula', async () => {
    const [tienda] = await e.sql(
      `INSERT INTO infraestructura.espacio (id_edificio, tipo, categoria_sala, nombre)
       VALUES ($1, 'SALA', 'TIENDA', 'Tienda') RETURNING id_espacio`,
      [escuela.id_edificio],
    );
    const alumno = await crearEstudiante(e);
    const respuesta = await enviar(fila(alumno, '19:00', '20:30', { id_aula: tienda.id_espacio }));
    expect([respuesta.status, respuesta.body.error.field]).toEqual([422, 'id_aula']);
    const clase = await crearClase(alumno, '15:00', '16:00');
    const cambio = await e.llamar('patch', `${CLASE}/${clase.id_clase}`, { id_aula: tienda.id_espacio });
    expect([cambio.status, cambio.body.error.field]).toEqual([422, 'id_aula']);
  });

  it('una clase de curso sigue el mismo criterio, y el aula puede faltar', async () => {
    const [sala] = await e.sql(
      `INSERT INTO infraestructura.espacio (id_edificio, tipo, categoria_sala, nombre)
       VALUES ($1, 'SALA', 'OFICINA', 'Oficina') RETURNING id_espacio`,
      [escuela.id_edificio],
    );
    const [version] = await e.sql(
      `INSERT INTO servicios_educativos.curso_version (id_producto_educativo, nombre_version)
       SELECT min(id_producto_educativo), 'Aula' FROM servicios_educativos.producto_educativo RETURNING id_curso_version`,
    );
    const crear = (id_aula?: number) =>
      e.llamar('post', 'servicios_educativos/clase-curso', {
        id_curso_version: version.id_curso_version,
        ...{ fecha: FECHA, hora_inicio_real: '08:00', hora_fin_real: '09:00', id_aula },
      });
    const rechazada = await crear(sala.id_espacio);
    expect([rechazada.status, rechazada.body.error.field]).toEqual([422, 'id_aula']);
    expect((await crear()).status).toBe(201);
    expect((await crear(escuela.id_aula)).status).toBe(201);
  });

  it('sin ninguna aula activa se puede registrar en otro espacio; al volver a haberla se exige', async () => {
    const [sala] = await e.sql(
      `INSERT INTO infraestructura.espacio (id_edificio, tipo, categoria_sala, nombre)
       VALUES ($1, 'SALA', 'OFICINA', 'Única') RETURNING id_espacio`,
      [escuela.id_edificio],
    );
    const enLaSala = async () =>
      (await enviar(fila(await crearEstudiante(e), '19:00', '20:30', { id_aula: sala.id_espacio }))).status;
    await e.sql(`UPDATE infraestructura.espacio SET estado_registro = 'Inactivo' WHERE tipo = 'AULA'`);
    try {
      expect(await enLaSala()).toBe(201);
    } finally {
      await e.sql(`UPDATE infraestructura.espacio SET estado_registro = 'Activo' WHERE tipo = 'AULA'`);
    }
    expect(await enLaSala()).toBe(422);
  });

  it('una clase de curso guarda su tutor aunque no exista un empleado con ese número', async () => {
    const id_tutor = await otroTutor();
    await e.sql(`DELETE FROM administracion.empleado WHERE id_empleado = $1`, [id_tutor]);
    const [version] = await e.sql(
      `INSERT INTO servicios_educativos.curso_version (id_producto_educativo, nombre_version)
       SELECT min(id_producto_educativo), 'Prueba' FROM servicios_educativos.producto_educativo RETURNING id_curso_version`,
    );
    const clase = await e.ok('post', 'servicios_educativos/clase-curso', {
      id_curso_version: version.id_curso_version,
      ...{ fecha: FECHA, hora_inicio_real: '08:00', hora_fin_real: '09:00', id_tutor },
    });
    expect(Number(clase.id_tutor)).toBe(id_tutor);
    const inexistente = await e.llamar('patch', `servicios_educativos/clase-curso/${clase.id_clase_curso}`, {
      id_tutor: 99999999,
    });
    expect([inexistente.status, inexistente.body.error.field]).toEqual([422, 'id_tutor']);
  });
});
