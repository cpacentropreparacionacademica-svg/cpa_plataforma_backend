import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { migrarHastaAntesDe } from '../etapa2/migraciones-anteriores';
import { clave } from '../etapa3/agenda';
import { cita, DATOS } from './datos-anteriores';

jest.setTimeout(300000);

const TUTOR = 990001;
const enviado = JSON.stringify([{ id: '990003', falta: false, efectivo: '100.00', qr: '0.00', debe: '0.00' }]);
/** Otra clase cerrada, de un mes que contabilidad ya cerró, y lo que el tutor escribió en cada una. */
const MAS = `
  SET session_replication_role = replica;
  INSERT INTO servicios_educativos.clase_por_hora
    (id_clase, id_aula, id_estudiante, id_tutor, id_materia_tree, motivo, hora_llegada, hora_salida, estado_operativo)
    VALUES (9911, 9901, 990003, 9901, (SELECT min(id_tree) FROM servicios_educativos.materia_tree), 'APOYO', '2026-04-06 15:00', '2026-04-06 16:30', 'CERRADA');
  ${cita(9905, '2026-04-06', 'POR_CONFIRMAR')
    .replace('estado, cerrada_por', 'id_clase, estado, cerrada_por')
    .replace(`'POR_CONFIRMAR', 990001`, `9911, 'POR_CONFIRMAR', 990001`)}
  INSERT INTO servicios_educativos.cita_cierre (id_cita, hora_fin, enviado, fecha_envio, id_usuario)
    SELECT c, '2026-06-01 16:30', '${enviado}', now(), ${TUTOR} FROM unnest(ARRAY[9901, 9905]) AS c;
  INSERT INTO contabilidad.periodo_contable (codigo, anio, mes, fecha_inicio, fecha_fin, estado, fecha_cierre, id_usuario_cierre)
    VALUES ('2026-04', 2026, 4, '2026-04-01', '2026-04-30', 'CERRADO', now(), 1);
  SET session_replication_role = origin;`;

let e: Entorno;
beforeAll(async () => {
  e = await crearEntorno('calendario_anterior', {
    preparar: async (cliente) => {
      await migrarHastaAntesDe(cliente, '070');
      await cliente.query(DATOS + MAS);
    },
  });
});
afterAll(() => e?.cerrar());

const porRegularizar = async () => (await e.ok('get', 'agenda/por-regularizar')) as Fila[];
const cerrarMes = (codigo: string) =>
  e.sql(
    `INSERT INTO contabilidad.periodo_contable (codigo, anio, mes, fecha_inicio, fecha_fin, estado)
     VALUES ($1::text, left($1, 4)::int, substr($1, 6, 2)::int, ($1 || '-01')::date, (($1 || '-01')::date + interval '1 month - 1 day')::date, 'ABIERTO')
     ON CONFLICT DO NOTHING`,
    [codigo],
  );

it('ninguna se pierde: lo dictado espera al tutor y lo demás sigue igual', async () => {
  const estados = await e.sql(
    `SELECT id_cita::int, estado, (SELECT COUNT(*)::int FROM contabilidad.declaracion_cobro d WHERE d.id_cita = c.id_cita) AS declaraciones
       FROM servicios_educativos.cita c ORDER BY 1`,
  );
  expect(estados.map((c) => [c.id_cita, c.estado, c.declaraciones])).toEqual([
    [9901, 'OBSERVADA', 0],
    [9902, 'NO_ASISTIO', 1],
    [9903, 'CANCELADA', 1],
    [9904, 'PROGRAMADA', 0],
    [9905, 'OBSERVADA', 0],
  ]);
  const lista = await porRegularizar();
  expect(lista.map(({ id_cita }) => id_cita)).toEqual(['9905', '9901', '9904']);
  // Agendada y nunca iniciada: también espera a coordinación.
  expect(lista[2]).toMatchObject({ estado: 'PROGRAMADA', sin_registrar: true, por_regularizar: false });
  expect(lista[1]).toMatchObject({
    por_regularizar: true,
    acciones: ['CORREGIR', 'VOLVER_A_PROGRAMADA'],
    declaracion: null,
  });
  expect(lista[1].observacion).toContain('antes de activar los cobros');
});

it('su mes no se cierra mientras falten, ni por la API ni con SQL directo', async () => {
  await cerrarMes('2026-06');
  const [{ id }] = await e.sql(`SELECT id_periodo AS id FROM contabilidad.periodo_contable WHERE codigo = '2026-06'`);
  const respuesta = await e.llamar(
    'post',
    `contabilidad/reportes/periodos/${id}/cerrar`,
    { motivo_pendientes: 'Lo vemos después' },
    { clave: clave() },
  );
  expect([respuesta.status, respuesta.body.error]).toMatchObject([
    409,
    { code: 'DECLARACIONES_PENDIENTES', observadas: 1 },
  ]);
  await expect(
    e.sql(
      `UPDATE contabilidad.periodo_contable SET estado = 'CERRADO', motivo_pendientes = 'Forzado', fecha_cierre = now(), id_usuario_cierre = 1 WHERE codigo = '2026-06'`,
    ),
  ).rejects.toThrow(/observado/);
});

it.each([
  ['de un mes abierto', '9901'],
  ['de un mes que ya se había cerrado', '9905'],
])('la %s se reenvía desde lo escrito, se confirma y deja de esperar', async (_caso, id) => {
  const abierta = await e.ok('post', `tutor/citas/${id}/cierre`, {}, { usuario: TUTOR });
  expect(abierta.alumnos).toMatchObject([{ id: '990003', efectivo: '100.00' }]);
  const corregir = (alumno: Fila) =>
    e.llamar(
      'post',
      `tutor/citas/${id}/corregir`,
      { version: abierta.version, alumnos: [{ id: '990003', falta: false, efectivo: '100.00', ...alumno }] },
      { usuario: TUTOR, clave: clave() },
    );
  // Lo que se escribió entonces nadie lo comprobó: faltaban 5.
  expect((await corregir({})).body.error).toMatchObject({ code: 'DECLARACION_NO_CUADRA', faltan: '5.00' });
  expect((await corregir({ debe: '5.00' })).status).toBe(200);
  const [declaracion] = await e.sql(
    `SELECT id_declaracion AS id, version_registro AS version_fila, fecha::text FROM contabilidad.declaracion_cobro WHERE id_cita = $1`,
    [id],
  );
  const confirmar = (fecha_contable?: string) =>
    e.llamar(
      'post',
      `contabilidad/declaraciones/${declaracion.id}/confirmar`,
      { version_fila: declaracion.version_fila, efectivo_recibido: '100.00', qr_recibido: '0', fecha_contable },
      { clave: clave() },
    );
  if (id === '9905') {
    expect((await confirmar()).body.error.code).toBe('PERIODO_CERRADO');
    expect((await confirmar('2026-05-20')).status).toBe(200);
  } else expect((await confirmar()).status).toBe(200);
  expect((await porRegularizar()).map(({ id_cita }) => id_cita)).not.toContain(id);
});

it('un servidor anterior no puede dejar una falta con cargo sin su declaración', async () => {
  const falta = e.db.transaction(async (manager) => {
    await manager.query(
      `UPDATE servicios_educativos.cita_estudiante SET estado = 'FALTO', cargo = precio_si_falta WHERE id_cita = 9904`,
    );
    await manager.query(
      `UPDATE servicios_educativos.cita SET estado = 'NO_ASISTIO', cerrada_por = 990001 WHERE id_cita = 9904`,
    );
  });
  await expect(falta).rejects.toThrow(/falta su declaración/);
  expect(await e.sql(`SELECT estado FROM servicios_educativos.cita WHERE id_cita = 9904`)).toEqual([
    { estado: 'PROGRAMADA' },
  ]);
});
