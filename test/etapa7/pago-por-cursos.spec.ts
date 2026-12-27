import type { Fila } from '../etapa1/entorno';
import { error } from '../etapa4/cobros';
import { clave } from '../etapa3/agenda';
import { crearCursos, Cursos } from './cursos';

jest.setTimeout(240000);

let s: Cursos;
let curso: string;
let sesiones: string[];
const MARZO = { desde: '2027-03-01', hasta: '2027-03-31' };

/** Cinco martes de marzo, de 08:00 a 10:00: Bs 50 cada uno a Bs 25 la hora. */
beforeAll(async () => {
  s = await crearCursos('pago_cursos');
  // Sin tarifa propia rige la general, Bs 25 la hora.
  await s.e.sql(`UPDATE persona.persona_tutor SET pago_por_hora = NULL WHERE id_tutor = $1`, [s.tutorAna]);
  curso = await s.curso();
  sesiones = (
    await s.e.sql(
      `SELECT id_clase_curso::text AS id FROM servicios_educativos.clase_curso WHERE id_curso_version = $1 ORDER BY fecha`,
      [curso],
    )
  ).map(({ id }) => id);
  await s.matricular(curso, s.alumnos[0], { debe: '400' });
  await s.reloj('2027-04-01T09:00:00');
});
afterEach(() => s.cuadra());
afterAll(() => s?.e.cerrar());

/** Son de marzo y ya es abril: la anota coordinación. */
const asistencia = (id: string, estado_asistencia = 'Asistió') =>
  s.e.ok(
    'post',
    'servicios_educativos/asistencia-clase-curso',
    { id_clase_curso: Number(id), id_estudiante: Number(s.alumnos[0]), estado_asistencia },
    { usuario: s.coordinacion },
  );
const previa = (mas: Fila = {}) => s.contaOk('liquidaciones/previa', { id_tutor: s.tutorAna, ...MARZO, ...mas });
const preparar = (mas: Fila = {}, usuario?: number) =>
  s.conta('liquidaciones', { id_tutor: s.tutorAna, ...MARZO, ...mas }, usuario);

it('solo entra lo dictado: con asistencia, o marcado por coordinación', async () => {
  expect(await previa()).toMatchObject({ clases: [], cursos_sin_asistencia: 5 });
  await asistencia(sesiones[0]);
  await asistencia(sesiones[1], 'Falta');
  await s.e.ok(
    'patch',
    `servicios_educativos/clase-curso/${sesiones[2]}`,
    { estado: 'Dictada' },
    { usuario: s.coordinacion },
  );
  const p = await previa();
  expect(p).toMatchObject({ subtotal: '100.00', cursos_sin_asistencia: 2, ajustes_del_periodo: [] });
  expect(p.clases.map(({ id_clase_curso }: Fila) => id_clase_curso)).toEqual([sesiones[0], sesiones[2]]);
  expect(p.clases[0]).toMatchObject({
    concepto: 'CURSO',
    tarifa_hora: '25.00',
    importe: '50.00',
    segundos: 7200,
    curso: expect.any(String),
  });
});

it('cambiar la tarifa del tutor no mueve lo ya dado', async () => {
  await s.e.sql(`UPDATE persona.persona_tutor SET pago_por_hora = 30 WHERE id_tutor = $1`, [s.tutorAna]);
  const p = await previa();
  expect(p.clases.map(({ importe }: Fila) => importe)).toEqual(['50.00', '50.00']);
});

it('el cierre anual lo advierte con su monto', async () => {
  const { PUNTOS } = await import('../../src/modules/contabilidad/gestion/control.puntos');
  const punto = PUNTOS.find(({ codigo }) => codigo === 'CLASES_SIN_LIQUIDAR');
  const [fila] = await s.e.sql(punto!.sql, ['2027-01-01', '2027-12-31']);
  expect([punto!.nivel, fila.cantidad, Number(fila.importe)]).toEqual(['ADVIERTE', 2, 100]);
  expect(fila.ejemplos[0]).toMatch(/2 clases, Bs 100\.00/);
});

it('dos contadores a la vez la pagan una sola vez, y liquidada no se mueve', async () => {
  const dos = await Promise.all([preparar(), preparar({}, s.contador2)]);
  expect(dos.map(({ status }) => status).sort()).toEqual([201, 409]);
  const liquidacion = dos.find(({ status }) => status === 201)!.body.data;
  expect(liquidacion).toMatchObject({ subtotal: '100.00', total: '100.00' });
  expect(liquidacion.clases[0]).toMatchObject({
    concepto: 'CURSO',
    id_clase_curso: sesiones[0],
    curso: expect.any(String),
    hora_inicio_real: '08:00:00',
  });
  expect((await previa()).clases).toEqual([]);
  const mover = await s.e.llamar(
    'patch',
    `servicios_educativos/clase-curso/${sesiones[0]}`,
    { hora_fin_real: '11:00' },
    { usuario: s.coordinacion },
  );
  expect(error(mover)).toEqual([409, 'DOCUMENTO_CONTABILIZADO']);

  const { version_fila, id } = liquidacion;
  const aprobada = await s.contaOk(`liquidaciones/${id}/aprobar`, { version_fila });
  await s.contaOk(`liquidaciones/${id}/pagar`, {
    version_fila: aprobada.version_fila,
    medio: 'EFECTIVO',
    descuento_faltantes: '0',
  });
  const pago = await s.e.ok('get', `tutor/pagos/${id}`, undefined, { usuario: s.ana });
  expect(pago.clases).toHaveLength(2);
  expect(pago.clases[0].curso).toEqual(expect.any(String));

  // Anular todo devuelve las horas a pendientes.
  await s.contaOk(`liquidaciones/${id}/anular`, { motivo: 'Error' });
  await s.contaOk(`liquidaciones/${id}/anular`, { motivo: 'Error' });
  expect((await previa()).subtotal).toBe('100.00');
});

it('si hubo un ajuste a mano en el periodo, avisa y deja anotar lo ya pagado', async () => {
  const id = s.alumnos[1];
  await s.reloj('2027-03-15T08:00:00');
  const dc = await s.dictar([{ id, efectivo: '105.00' }], { fecha: '2027-03-15' });
  await s.confirmar(dc);
  await s.reloj('2027-04-01T09:00:00');
  // Como se hacía antes: una clase y un ajuste por el curso.
  const antigua = await s.conta('liquidaciones', {
    id_tutor: s.tutorAna,
    desde: '2027-03-15',
    hasta: '2027-03-15',
    ajuste: '50',
    motivo_ajuste: 'Curso del martes',
  });
  expect(antigua.status).toBe(201);
  const p = await previa();
  expect(p.ajustes_del_periodo).toMatchObject([{ ajuste: '50.00', motivo: 'Curso del martes' }]);
  const { status, body } = await preparar();
  expect([status, body.error]).toMatchObject([409, { code: 'AJUSTES_EN_EL_PERIODO', ajustes: [{ ajuste: '50.00' }] }]);

  const marcar = (ruta: string, usuario = s.contador) =>
    s.conta(`liquidaciones/${ruta}`, { sesiones: [sesiones[0]], motivo: 'Pagada con el ajuste' }, usuario);
  expect((await marcar('cursos-pagados', s.coordinacion)).status).toBe(403);
  const dos = await Promise.all([marcar('cursos-pagados'), marcar('cursos-pagados', s.contador2)]);
  expect(dos.map((r) => r.status).sort()).toEqual([200, 409]);
  const despues = await previa();
  expect(despues).toMatchObject({ subtotal: '50.00', cursos_pagados_aparte: [{ id_clase_curso: sesiones[0] }] });
  expect((await marcar('cursos-por-pagar')).status).toBe(200);
  expect((await previa()).clases).toHaveLength(2);

  const confirma = await preparar({ confirma_ajustes: true });
  expect([confirma.status, confirma.body.data?.subtotal]).toEqual([201, '100.00']);
});

it('repetir el envío no prepara otra', async () => {
  await asistencia(sesiones[3]);
  const cuerpo = { id_tutor: s.tutorAna, ...MARZO, confirma_ajustes: true };
  const opciones = { usuario: s.contador, clave: clave() };
  const [a, b] = [
    await s.e.ok('post', 'contabilidad/liquidaciones', cuerpo, opciones),
    await s.e.ok('post', 'contabilidad/liquidaciones', cuerpo, opciones),
  ];
  expect(b.id).toBe(a.id);
});

it('el tutor toma la asistencia ese día: ni antes ni después, porque de ella sale su pago', async () => {
  await s.reloj('2027-03-08T20:00:00');
  const marcar = () =>
    s.e.llamar(
      'put',
      `tutor/clases-curso/${sesiones[4]}/asistencia`,
      { asistencias: [{ id_estudiante: Number(s.alumnos[0]), estado_asistencia: 'Asistió' }] },
      { usuario: s.ana },
    );
  const momento = async () =>
    (await s.e.ok('get', `tutor/clases-curso/${sesiones[4]}`, undefined, { usuario: s.ana })).momento_asistencia;
  expect([await momento(), error(await marcar())]).toEqual(['FUTURA', [409, 'CLASE_FUERA_DE_FECHA']]);
  await s.reloj('2027-03-30T07:50:00');
  expect([await momento(), (await marcar()).status]).toEqual(['ABIERTA', 200]);
  // Hasta que termina el día puede corregirla.
  await s.reloj('2027-03-30T23:59:00');
  expect([await momento(), (await marcar()).status]).toEqual(['ABIERTA', 200]);
  await s.reloj('2027-03-31T00:00:00');
  expect([await momento(), error(await marcar())]).toEqual(['PASADA', [409, 'ASISTENCIA_VENCIDA']]);
  const porFuera = await s.e.llamar(
    'post',
    'servicios_educativos/asistencia-clase-curso',
    { id_clase_curso: Number(sesiones[1]), id_estudiante: Number(s.alumnos[0]), estado_asistencia: 'Asistió' },
    { usuario: s.ana },
  );
  expect(porFuera.status).toBe(403);
});
