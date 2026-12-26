import { readFileSync } from 'fs';
import path from 'path';
import { DataSource } from 'typeorm';
import { clave, LUNES } from '../etapa3/agenda';
import { Cobros, crearCobros, error } from './cobros';

jest.setTimeout(240000);

let s: Cobros;
beforeEach(async () => {
  s = await crearCobros('revision_cobros');
});
afterEach(() => s?.e.cerrar());

const esperar = (ms: number) => new Promise((seguir) => setTimeout(seguir, ms));
const clase = async (datos = {}, recibido = {}) => {
  const declarada = await s.dictar([{ id: s.alumnos[0], efectivo: '105.00' }], datos);
  expect((await s.confirmar(declarada, recibido)).status).toBe(200);
  return declarada;
};
const periodo = () => ({ id_tutor: s.tutorAna, desde: LUNES, hasta: LUNES });
const aprobada = async () => {
  const borrador = await s.contaOk('liquidaciones', periodo());
  return s.contaOk(`liquidaciones/${borrador.id}/aprobar`, { version_fila: borrador.version_fila });
};
const cuentaDe = async (codigo: string) =>
  Number((await s.e.sql(`SELECT id_cuenta FROM contabilidad.cuenta WHERE codigo = $1`, [codigo]))[0].id_cuenta);

it('devolver una clase mientras otra persona la liquida: gana una sola', async () => {
  const declarada = await clase();
  const db = s.e.app.get(DataSource);
  // La liquidación ya leyó las clases y espera su número: es el peor momento para devolver una.
  const freno = db.createQueryRunner();
  await s.e.sql(`SELECT infraestructura.fn_siguiente_numero('LQ', $1::date)`, [LUNES]);
  await freno.startTransaction();
  await freno.query(`SELECT 1 FROM infraestructura.correlativo_documento WHERE serie = 'LQ' FOR UPDATE`);
  const preparada = Promise.resolve(s.conta('liquidaciones', periodo())).then((r) => r);
  await esperar(1200);
  const devuelta = Promise.resolve(s.conta(`declaraciones/${declarada.id}/devolver`, { motivo: 'Error' })).then(
    (r) => r,
  );
  await esperar(1200);
  await freno.commitTransaction();
  await freno.release();
  const [a, b] = await Promise.all([preparada, devuelta]);
  await s.cuadra();
  expect([a.status, ...error(b)]).toEqual([201, 409, 'CLASE_EN_PLANILLA']);
});

it('si parte de una liquidación ya se pagó con un asiento manual, no se paga otra vez entera', async () => {
  await clase();
  const lista = await aprobada();
  expect(lista.total).toBe('67.50');
  await s.contaOk('transaccion/con-movimientos', {
    transaccion: { tipo_transaccion: 'GENERAL', fecha_transaccion: LUNES, glosa: 'Adelanto' },
    movimientos: [
      { id_cuenta: await cuentaDe(`2.1.03.T${s.tutorAna}`), debe: 20, haber: 0 },
      { id_cuenta: await cuentaDe('1.1.01.001'), debe: 0, haber: 20 },
    ],
  });
  const pago = await s.conta(`liquidaciones/${lista.id}/pagar`, {
    ...{ version_fila: lista.version_fila, medio: 'EFECTIVO', descuento_faltantes: '0' },
  });
  expect(error(pago)).toEqual([409, 'DOCUMENTO_CON_COBROS']);
  expect(await s.saldo(`2.1.03.T${s.tutorAna}`)).toBe('47.50');
});

it('nadie anula su propio pago, ni la confirmación de su clase, aunque pueda anular los demás', async () => {
  const declarada = await clase({}, { efectivo_recibido: '95.00' });
  await s.e.sql(
    `INSERT INTO seguridad.usuario_rol (id_persona, id_rol) SELECT $1, id_rol FROM seguridad.rol WHERE codigo = 'CONTADOR'`,
    [s.ana],
  );
  const devolver = await s.conta(`declaraciones/${declarada.id}/devolver`, { motivo: 'Sin faltante' }, s.ana);
  expect(error(devolver)).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
  const recibo = await s.contaOk(`rendicion/${s.tutorAna}/cobros`, { efectivo: '4.00' });
  expect(error(await s.conta(`recibos/${recibo.id}/anular`, { motivo: 'Mío' }, s.ana))).toEqual([
    ...[403, 'SEPARACION_DE_FUNCIONES'],
  ]);
  const lista = await aprobada();
  const pagada = await s.contaOk(`liquidaciones/${lista.id}/pagar`, {
    ...{ version_fila: lista.version_fila, medio: 'EFECTIVO', descuento_faltantes: '6.00' },
  });
  const anular = await s.conta(`liquidaciones/${lista.id}/anular`, { motivo: 'Otra vez' }, s.ana);
  expect(error(anular)).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
  const diario = await s.conta(`transaccion/${pagada.id_asiento_pago}/revert`, { motivo: 'Por el diario' }, s.ana);
  expect(error(diario)).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
  expect((await s.leer(`liquidaciones/${lista.id}`)).estado).toBe('PAGADO');
});

it('el saldo que se muestra es el que se valida, también si la clase empezó la noche en que vence', async () => {
  const [a] = s.alumnos;
  await s.e.sql(`UPDATE servicios_educativos.agenda_regla SET hora_apertura = '00:00', hora_cierre = '23:59'`);
  await s.vender(a, { vence: LUNES });
  await s.reloj(`${LUNES}T20:00:00`);
  const cita = await s.crear({ fecha: '2027-03-02', hora_inicio: '00:00', hora_fin: '01:00' });
  const ver = async () =>
    (await s.e.ok('get', `tutor/citas/${cita.id_cita}`, undefined, { usuario: s.ana })).alumnos[0]
      .saldo_paquete_minutos;
  // Programada para el día siguiente al vencimiento: todavía no lo cubre.
  expect(await ver()).toBe(0);
  await s.reloj(`${LUNES}T23:50:00`);
  await s.e.ok('post', `tutor/citas/${cita.id_cita}/iniciar`, { version: 1 }, { usuario: s.ana, clave: clave() });
  expect(await ver()).toBe(600);
  await s.reloj('2027-03-02T00:50:00');
  const abierto = await s.e.ok('post', `tutor/citas/${cita.id_cita}/cierre`, {}, { usuario: s.ana, clave: clave() });
  expect(abierto.alumnos[0].saldo_paquete_minutos).toBe(600);
  const alumnos = [{ id: a, falta: false, minutos_paquete: 60 }];
  const cerrar = { version: 2, alumnos };
  await s.e.ok('post', `tutor/citas/${cita.id_cita}/cerrar`, cerrar, { usuario: s.ana, clave: clave() });
  expect(await ver()).toBe(600);
  await s.cuadra();
});

it('deshacer una cancelación deja escrito quién la deshizo, no quién la contó', async () => {
  await s.reloj(`${LUNES}T08:00:00`);
  const cita = await s.crear({ hora_inicio: '10:00', hora_fin: '11:00' });
  const { operacion } = await s.e.ok(
    'post',
    `tutor/citas/${cita.id_cita}/cancelar`,
    { version: 1, motivo: 'AVISO_ALUMNO' },
    { usuario: s.ana, clave: clave() },
  );
  const { id, version_fila } = await s.declaracion(cita.id_cita);
  const contado = { version_fila, efectivo_recibido: '0', qr_recibido: '0' };
  await s.e.ok('put', `contabilidad/declaraciones/${id}/recibido`, contado, { usuario: s.contador });
  await s.e.ok('post', `tutor/operaciones/${operacion.id}/deshacer`, undefined, { usuario: s.ana });
  const [evento] = await s.e.sql(
    `SELECT id_usuario::int AS por FROM contabilidad.declaracion_evento WHERE id_declaracion = $1 AND tipo = 'RETIRADA'`,
    [id],
  );
  expect(evento.por).toBe(s.ana);
});

it('una cuenta con saldo no cambia de dueño ni de uso desde la pantalla genérica', async () => {
  const [a, b] = s.alumnos;
  await s.confirmar(await s.dictar([{ id: a, debe: '105.00' }]));
  await s.vender(a);
  const asignaciones = await s.e.sql(
    `SELECT id_cuenta_asignacion AS id, entidad_tipo FROM contabilidad.cuenta_asignacion WHERE id_persona_estudiante = $1 ORDER BY 2`,
    [a],
  );
  expect(asignaciones).toHaveLength(2);
  for (const { id } of asignaciones) {
    for (const cambio of [{ id_persona_estudiante: b }, { entidad_tipo: 'SUCURSAL' }]) {
      const cambiada = await s.e.llamar('patch', `contabilidad/cuenta-asignacion/${id}`, cambio, {
        usuario: s.contador,
      });
      expect(error(cambiada)).toEqual([409, 'DOCUMENTO_CONTABILIZADO']);
    }
  }
  await s.cuadra();
  expect((await s.leer(`deudas/${a}`)).saldo).toBe('105.00');
});

it('volver a aplicar la 065 después de la 073 no recorta la vista: la base lo rechaza entero', async () => {
  const columnas = () =>
    s.e.sql(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'v_pendientes_pago_tutor' ORDER BY ordinal_position`,
    );
  const antes = await columnas();
  expect(antes).toHaveLength(11);
  const archivo = path.resolve(__dirname, '../../docs/db/migrations/065_tarifa_y_pago_por_hora.sql');
  await expect(s.e.db.transaction((m) => m.query(readFileSync(archivo, 'utf8')))).rejects.toThrow(/drop columns/);
  expect(await columnas()).toEqual(antes);
});
