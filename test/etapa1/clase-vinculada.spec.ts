import { crearEscuela, crearEstudiante, crearPersona, unico } from './datos';
import { crearEntorno, Entorno, Fila } from './entorno';

jest.setTimeout(240000);

/** El parte cobra la clase que ya está registrada en lugar de crear otra: al tutor se le paga una vez. */
const PARTE = 'contabilidad/venta-clase/registrar-batch';
const UNA = 'contabilidad/venta-clase/registrar';
const CLASE = 'servicios_educativos/clase-por-hora';
const FECHA = '2026-07-10';
let e: Entorno;
let escuela: Awaited<ReturnType<typeof crearEscuela>>;

beforeAll(async () => {
  e = await crearEntorno('vinculada');
  escuela = await crearEscuela(e);
});
afterAll(() => e?.cerrar());

const fila = (id_estudiante: number, desde = '15:00', hasta = '16:00', extra: Fila = {}) => ({
  ...{ hora_ingreso: desde, hora_salida: hasta, id_estudiante, motivo_clase: 'APOYO' },
  ...{ id_tutor: escuela.id_tutor, id_aula: escuela.id_aula, id_materia_tree: escuela.id_materia_tree },
  ...{ efectivo: 100, precio_unitario: 100 },
  ...extra,
});
const enviar = (...items: Fila[]) => e.llamar('post', PARTE, { fecha: FECHA, items });
const crearClase = (id_estudiante: number, desde = '15:00', hasta = '16:00', extra: Fila = {}) =>
  e.llamar('post', CLASE, {
    ...{ id_estudiante, id_tutor: escuela.id_tutor, id_aula: escuela.id_aula, motivo: 'APOYO' },
    ...{ id_materia_tree: escuela.id_materia_tree, estado_operativo: 'CERRADA', atraso_motivo: 'Se anotó después' },
    ...{ hora_llegada: `${FECHA}T${desde}`, hora_salida: `${FECHA}T${hasta}` },
    ...extra,
  });
const idDe = async (respuesta: ReturnType<typeof crearClase>) => Number((await respuesta).body.data.id_clase);
/** [clases que se pagarían al tutor, ventas vigentes] de un alumno. */
const cuenta = async (alumno: number) => {
  const [n] = await e.sql(
    `SELECT (SELECT count(*)::int FROM contabilidad.v_pendientes_pago_tutor p
               JOIN servicios_educativos.clase_por_hora c USING (id_clase)
              WHERE c.id_estudiante = $1 AND c.estado_registro = 'Activo') AS por_pagar,
            (SELECT count(*)::int FROM contabilidad.transaccion_venta
              WHERE id_cliente = $1 AND estado_documento = 'CONTABILIZADO') AS ventas`,
    [alumno],
  );
  return [n.por_pagar, n.ventas];
};

it.each([PARTE, UNA])('coincide con una clase sin cobrar: la cobra y avisa (%s)', async (ruta) => {
  const alumno = await crearEstudiante(e);
  const clase = await idDe(crearClase(alumno));
  const cuerpo = ruta === UNA ? { fecha: FECHA, ...fila(alumno) } : { fecha: FECHA, items: [fila(alumno)] };
  const data = await e.ok('post', ruta, cuerpo);
  const registro = data.registros?.[0] ?? data;
  expect(Number(registro.clase_por_hora.id_clase)).toBe(clase);
  expect(registro.warnings.join()).toContain(`La clase ya estaba registrada con el número ${clase}`);
  expect(await cuenta(alumno)).toEqual([1, 1]);
  const repetido = await enviar(fila(alumno));
  expect([repetido.status, repetido.body.error]).toEqual([
    409,
    expect.objectContaining({ code: 'CLASE_YA_COBRADA', field: 'hora_ingreso', index: 0 }),
  ]);
});

it('anular esa venta no anula la clase, que ya existía, y se puede volver a cobrar', async () => {
  const alumno = await crearEstudiante(e);
  const clase = await idDe(crearClase(alumno));
  for (let vez = 0; vez < 2; vez += 1) {
    const [registro] = (await e.ok('post', PARTE, { fecha: FECHA, items: [fila(alumno)] })).registros;
    expect(Number(registro.clase_por_hora.id_clase)).toBe(clase);
    const anulada = await e.ok('post', `contabilidad/venta/${registro.transaccion.id_transaccion}/anular`, {
      motivo: 'Prueba',
    });
    expect(anulada.clases_anuladas).toEqual([]);
    expect(await cuenta(alumno)).toEqual([1, 0]);
  }
});

it.each([
  ['empieza antes', '14:30', '15:30'],
  ['queda dentro', '15:15', '15:45'],
  ['la contiene', '14:00', '17:00'],
  ['empieza igual y dura más', '15:00', '16:30'],
])('se cruza sin coincidir (%s): 409 que dice cuál es, y no guarda nada', async (_caso, desde, hasta) => {
  const alumno = await crearEstudiante(e);
  const clase = await idDe(crearClase(alumno));
  const respuesta = await enviar(fila(await crearEstudiante(e), '08:00', '09:00'), fila(alumno, desde, hasta));
  expect([respuesta.status, respuesta.body.error]).toEqual([
    409,
    { code: 'CLASE_YA_REGISTRADA', field: 'hora_ingreso', fields: ['hora_ingreso'], index: 1 },
  ]);
  expect(respuesta.body.message).toContain(`la clase ${clase}, del 10/07/2026 de 15:00 a 16:00`);
  // Ni nombres ni importes: solo la clase, que es del alumno y tutor que se enviaron.
  expect(respuesta.body.message).not.toMatch(/Prueba|Bs|100/);
  expect(await cuenta(alumno)).toEqual([1, 0]);
});

it('una clase abierta en ese horario no se duplica: se pide cerrarla', async () => {
  const alumno = await crearEstudiante(e);
  await crearClase(alumno, '15:00', '16:00', { hora_salida: null, estado_operativo: 'ABIERTA' });
  const respuesta = await enviar(fila(alumno));
  expect([respuesta.status, respuesta.body.error.code]).toEqual([409, 'CLASE_YA_REGISTRADA']);
  expect(respuesta.body.message).toContain('sin cerrar');
});

it('no confunde clases legítimas: seguidas, otro alumno, otro tutor, anulada', async () => {
  const [alumno, otro] = [await crearEstudiante(e), await crearEstudiante(e)];
  const [{ id_tutor }] = await e.sql(
    `INSERT INTO persona.persona_tutor (id_persona, pago_por_hora, nivel_experiencia, tipo_estudiante_especialidad)
     VALUES ($1, 45, 'SENIOR', 'UNIVERSITARIO') RETURNING id_tutor`,
    [await crearPersona(e, 'Tutor')],
  );
  const anulada = await idDe(crearClase(alumno, '17:00', '18:00'));
  await e.ok('patch', `${CLASE}/${anulada}`, { estado_operativo: 'ANULADA' });
  await crearClase(alumno);
  const respuesta = await enviar(
    fila(alumno, '14:00', '15:00'),
    fila(alumno, '16:00', '17:00'),
    fila(alumno, '17:00', '18:00'),
    fila(otro),
    fila(alumno, '15:00', '16:00', { id_tutor: Number(id_tutor) }),
  );
  expect([respuesta.status, respuesta.body.message]).toEqual([201, expect.any(String)]);
  expect(await cuenta(alumno)).toEqual([5, 4]);
});

it('una clase que cruza la medianoche se registra, y el parte la reconoce', async () => {
  const alumno = await crearEstudiante(e);
  const clase = await idDe(crearClase(alumno, '23:00', '', { hora_salida: '2026-07-11T00:30' }));
  const [registro] = (await e.ok('post', PARTE, { fecha: FECHA, items: [fila(alumno, '23:00', '00:30')] })).registros;
  expect(Number(registro.clase_por_hora.id_clase)).toBe(clase);
  const siguiente = await e.llamar('post', PARTE, { fecha: '2026-07-11', items: [fila(alumno, '00:30', '01:30')] });
  expect(siguiente.status).toBe(201);
});

it('registrar dos veces la misma clase se rechaza en su pantalla, en lote y por SQL', async () => {
  const alumno = await crearEstudiante(e);
  const clase = await idDe(crearClase(alumno));
  const otra = await crearClase(alumno);
  expect([otra.status, otra.body.error]).toEqual([
    409,
    expect.objectContaining({ code: 'CLASE_YA_REGISTRADA', field: 'hora_llegada' }),
  ]);
  expect(otra.body.message).toContain(`la clase ${clase}`);
  const registro = {
    ...{ id_estudiante: alumno, id_tutor: escuela.id_tutor, id_aula: escuela.id_aula, motivo: 'APOYO' },
    ...{ id_materia_tree: escuela.id_materia_tree, estado_operativo: 'CERRADA', atraso_motivo: 'Se anotó después' },
  };
  const dia = (hora: string) => ({
    ...registro,
    hora_llegada: `${FECHA}T${hora}:00`,
    hora_salida: `${FECHA}T${hora}:50`,
  });
  for (const ruta of ['batch', 'batch/process']) {
    const lote = await e.llamar('post', `${CLASE}/${ruta}`, { items: [dia('09'), dia('15')] });
    expect([ruta, lote.status, lote.body.error?.code]).toEqual([ruta, 409, 'CLASE_YA_REGISTRADA']);
  }
  expect(await cuenta(alumno)).toEqual([1, 0]);
  await expect(
    e.sql(
      `INSERT INTO servicios_educativos.clase_por_hora
         (id_aula, id_estudiante, id_tutor, id_materia_tree, hora_llegada, hora_salida, motivo, estado_operativo)
       SELECT id_aula, id_estudiante, id_tutor, id_materia_tree, hora_llegada, hora_salida, motivo, estado_operativo
         FROM servicios_educativos.clase_por_hora WHERE id_clase = $1`,
      [clase],
    ),
  ).rejects.toThrow(/ya tiene registrada/);
});

it('a la vez: registrar la clase, enviarla en el parte y moverla deja una clase y un cobro', async () => {
  for (let vuelta = 0; vuelta < 12; vuelta += 1) {
    const [alumno, otro] = [await crearEstudiante(e), await crearEstudiante(e)];
    if (vuelta % 3 === 0) await crearClase(alumno);
    const respuestas = await Promise.all([
      crearClase(alumno),
      e.llamar('post', PARTE, { fecha: FECHA, items: [fila(otro), fila(alumno)] }, { clave: unico('a') }),
      crearClase(alumno),
      e.llamar('post', PARTE, { fecha: FECHA, items: [fila(alumno), fila(otro)] }, { clave: unico('b') }),
      e.llamar('post', UNA, { fecha: FECHA, ...fila(alumno) }, { clave: unico('c') }),
    ]);
    const inesperadas = respuestas.filter((r) => ![201, 409].includes(r.status) || r.body.error?.code === 'REINTENTAR');
    expect(inesperadas.map((r) => r.body)).toEqual([]);
    expect(await cuenta(alumno)).toEqual([1, 1]);
  }
});

it('a la vez que otra persona la mueve o la anula, nunca queda cobrada una clase anulada ni duplicada', async () => {
  for (let vuelta = 0; vuelta < 16; vuelta += 1) {
    const alumno = await crearEstudiante(e);
    const clase = await idDe(crearClase(alumno));
    const cambio = vuelta % 2 ? { estado_operativo: 'ANULADA' } : { hora_llegada: `${FECHA}T15:30` };
    const [parte] = await Promise.all([enviar(fila(alumno)), e.llamar('patch', `${CLASE}/${clase}`, cambio)]);
    expect([201, 409]).toContain(parte.status);
    expect(await cuenta(alumno)).toEqual(parte.status === 201 ? [1, 1] : [1, 0]);
  }
});
