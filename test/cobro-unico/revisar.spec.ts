import type { Fila } from '../etapa1/entorno';
import { stockDe } from '../etapa1/datos';
import { clave, LUNES } from '../etapa3/agenda';
import { cerrarMes, error } from '../etapa4/cobros';
import { fijarHoy } from '../etapa5/comun';
import { CONC, crearCuentaBancaria, csv, QR, subir } from '../etapa5/conciliacion/comun';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('revisar');
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});

/** Un cobro de todo a la vez. */
async function deTodo() {
  const deuda = await s.deber(s.a, HORAS[0]);
  // Después de que vence el paquete: sus horas no la cubren.
  const cita = await s.crear({ fecha: '2027-06-08' });
  const [paquete, bien] = [await s.paquete(), await s.producto()];
  const cuerpo: Fila = {
    id_estudiante: s.a,
    renglones: [
      {
        tipo: 'DEUDA',
        id_partida: deuda.id_partida,
        importe: '95.00',
        rebaja: { importe: '10.00', motivo: 'Hermanos' },
      },
      { tipo: 'CLASE', id_cita: cita.id_cita, importe: '105.00' },
      { tipo: 'PAQUETE', id_paquete: paquete },
      { tipo: 'PRODUCTO', id_bien: bien, cantidad: '3' },
    ],
    ...{ efectivo: '436.00', qr: '300.00', referencia_qr: 'QR-TODO', qr_total: '450.00' },
  };
  return { deuda, cita, paquete, bien, cuerpo, cobro: await s.cobrarOk(cuerpo) };
}

describe('El check', () => {
  it('lo da otra persona, sobre lo que está viendo y una sola vez', async () => {
    const cuerpo = { id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '50.00' }], efectivo: '50.00' };
    const propio = await s.cobrarOk(cuerpo, s.contador);
    expect(error(await s.revisar(propio.id))).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
    expect(error(await s.conta(`cobros/${propio.id}/observar`, { motivo: 'Yo mismo' }))).toEqual([
      403,
      'SEPARACION_DE_FUNCIONES',
    ]);
    expect(error(await s.revisar(propio.id, { version_fila: 99 }, s.contador2))).toEqual([
      409,
      'VERSION_DESACTUALIZADA',
    ]);
    const juntos = await Promise.all([1, 2, 3].map(() => s.revisar(propio.id, {}, s.contador2)));
    expect(juntos.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
    expect(await s.saldo(`2.1.07.E${s.a}`)).toBe('50.00');
    // Ni saltándose la API.
    await expect(
      s.e.sql(`UPDATE contabilidad.cobro_caja SET total = 1 WHERE id_cobro = $1`, [propio.id]),
    ).rejects.toThrow();
    await expect(s.e.sql(`DELETE FROM contabilidad.cobro_caja WHERE id_cobro = $1`, [propio.id])).rejects.toThrow();
  });

  it('si llega menos efectivo se observa; si llega más se explica y queda como sobrante', async () => {
    const cuerpo = { id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '50.00' }], efectivo: '50.00' };
    const { id } = await s.cobrarOk(cuerpo);
    expect(error(await s.revisar(id, { efectivo_recibido: '49.99' }))).toEqual([422, 'IMPORTE_NO_COINCIDE']);
    expect(error(await s.revisar(id, { efectivo_recibido: '52.00' }))).toEqual([400, 'DATO_OBLIGATORIO']);
    const { status, body } = await s.revisar(id, { efectivo_recibido: '52.00', motivo_diferencia: 'Había de más' });
    expect(status).toBe(200);
    const [{ caja }] = await s.e.sql(
      `SELECT SUM(debe)::numeric(12,2)::text AS caja FROM contabilidad.v_movimiento_contable WHERE id_transaccion = $1`,
      [body.data.id_asiento],
    );
    expect(caja).toBe('52.00');
    expect(await s.saldo(`2.1.07.E${s.a}`)).toBe('50.00');
  });

  it('observado vuelve a quien cobró, que lo corrige; nadie más', async () => {
    const { cobro, cuerpo, deuda, bien } = await deTodo();
    const observar = (motivo: string) => s.conta(`cobros/${cobro.id}/observar`, { motivo });
    expect((await observar('Falta el comprobante')).body.data).toMatchObject({
      ...{ estado: 'OBSERVADO', motivo_observado: 'Falta el comprobante' },
    });
    expect(error(await s.revisar(cobro.id))).toEqual([409, 'TRANSICION_NO_PERMITIDA']);
    const version = async () => (await s.verCaja(`cobros/${cobro.id}`)).version_fila;
    const corregir = async (datos: Fila, quien = s.cajero) =>
      s.caja(`cobros/${cobro.id}/corregir`, { ...cuerpo, ...datos, version_fila: await version() }, quien);
    expect((await corregir({}, s.cajero2)).status).toBe(404);
    expect(error(await corregir({ id_estudiante: s.b }))).toEqual([422, 'REGLA_NO_CUMPLIDA']);
    // Quita la clase y un producto, y paga menos.
    const renglones = [cuerpo.renglones[0], cuerpo.renglones[2], { ...cuerpo.renglones[3], cantidad: '1' }];
    const corregido = await corregir({ renglones, efectivo: '307.00', motivo: 'La clase no era' });
    expect(corregido.body.data).toMatchObject({ estado: 'POR_REVISAR', version: 2, total: '607.00' });
    expect(await s.enCaja()).toEqual({ efectivo: '307.00', qr: '300.00' });
    expect(await s.partida(deuda.id_partida)).toEqual({ saldo: '105.00', apartado: '105.00' });
    // El paquete es el mismo, no otro.
    expect(await s.e.sql(`SELECT COUNT(*)::int AS n FROM contabilidad.paquete_alumno`)).toEqual([{ n: 1 }]);
    await s.cuadra();
    expect((await s.revisar(cobro.id)).status).toBe(200);
    expect(await stockDe(s.e, Number(bien))).toBe(9);
    expect(await s.saldo(`2.1.07.E${s.a}`)).toBe('0.00');
    expect(error(await corregir({}))).toEqual([409, 'TRANSICION_NO_PERMITIDA']);
    const { historial } = await s.verCaja(`cobros/${cobro.id}`);
    expect(historial.map(({ tipo }: Fila) => tipo)).toEqual(['REGISTRADO', 'OBSERVADO', 'CORREGIDO', 'REVISADO']);
  });
});

describe('Anular', () => {
  const quedaComoAntes = async ({ deuda, bien }: Awaited<ReturnType<typeof deTodo>>) => {
    expect(await s.partida(deuda.id_partida)).toEqual({ saldo: '105.00', apartado: '0.00' });
    expect(await s.enCaja()).toEqual({ efectivo: '0.00', qr: '0.00' });
    expect(await stockDe(s.e, Number(bien))).toBe(10);
    expect(await s.saldo(`2.1.07.E${s.a}`)).toBe('0.00');
    expect(await s.e.sql(`SELECT DISTINCT estado FROM contabilidad.paquete_alumno`)).toEqual([{ estado: 'ANULADO' }]);
    expect(await s.e.sql(`SELECT DISTINCT estado FROM contabilidad.rebaja_deuda`)).toEqual([{ estado: 'ANULADA' }]);
    expect(await s.e.sql(`SELECT 1 FROM contabilidad.pago_qr_parte WHERE importe <> 0`)).toEqual([]);
    expect((await s.verCaja(`cobrar/alumnos/${s.a}`)).clases).toMatchObject([{ pagado: '0.00' }]);
  };

  it('antes del check lo anula quien cobró, y todo queda libre', async () => {
    const todo = await deTodo();
    const cuerpo = { motivo: 'Se arrepintió', version_fila: todo.cobro.version_fila };
    expect((await s.caja(`cobros/${todo.cobro.id}/anular`, cuerpo, s.cajero2)).status).toBe(404);
    expect((await s.caja(`cobros/${todo.cobro.id}/anular`, cuerpo)).body.data).toMatchObject({ estado: 'ANULADO' });
    await quedaComoAntes(todo);
    await s.cuadra();
    expect((await s.cobrar({ ...todo.cuerpo, es_otra: true })).status).toBe(201);
  });

  it('después del check lo anula contabilidad con el asiento contrario, desde el cobro o desde el asiento', async () => {
    const todo = await deTodo();
    const { id } = todo.cobro;
    const { id_asiento, version_fila } = (await s.revisar(id)).body.data;
    expect(error(await s.caja(`cobros/${id}/anular`, { motivo: 'Tarde', version_fila }))).toEqual([
      409,
      'TRANSICION_NO_PERMITIDA',
    ]);
    expect((await s.conta(`cobros/${id}/anular`, { motivo: 'No era' })).body.data).toMatchObject({ estado: 'ANULADO' });
    await quedaComoAntes(todo);
    expect(await s.saldo('4.1.01.001')).toBe('105.00');
    await s.cuadra();
    expect(error(await s.conta(`cobros/${id}/anular`, { motivo: 'Otra vez' }))).toEqual([
      409,
      'TRANSICION_NO_PERMITIDA',
    ]);

    // El camino de los libros hace lo mismo.
    const otro = await s.cobrarOk({ ...todo.cuerpo, es_otra: true });
    const asiento = (await s.revisar(otro.id)).body.data.id_asiento;
    expect(asiento).not.toBe(id_asiento);
    expect((await s.conta(`transaccion/${asiento}/revert`, { motivo: 'Desde los libros' })).status).toBeLessThan(300);
    expect(await s.verCaja(`cobros/${otro.id}`)).toMatchObject({ estado: 'ANULADO' });
    await quedaComoAntes(todo);
  });

  it('no se deshace un cobro cuyo paquete ya se usó, ni el paquete suelto', async () => {
    const paquete = await s.paquete();
    const cobro = await s.cobrarOk({
      ...{ id_estudiante: s.a, renglones: [{ tipo: 'PAQUETE', id_paquete: paquete }], efectivo: '500.00' },
    });
    const [{ id }] = await s.e.sql(`SELECT id_paquete_alumno AS id FROM contabilidad.paquete_alumno`);
    const vista = await s.leer(`paquetes/${id}`);
    expect(vista).toMatchObject({ cobro: { id: cobro.id, numero: cobro.numero }, acciones: [] });
    const { version_fila } = vista;
    const recibido = { version_fila, efectivo_recibido: '500.00', qr_recibido: '0.00' };
    for (const [ruta, cuerpo] of [
      ['confirmar', recibido],
      ['observar', { version_fila, motivo: 'Suelto' }],
      ['retirar', { motivo: 'Suelto' }],
      ['anular', { motivo: 'Suelto' }],
    ] as Array<[string, Fila]>) {
      expect([ruta, ...error(await s.conta(`paquetes/${id}/${ruta}`, cuerpo))]).toEqual([
        ruta,
        409,
        'PAQUETE_DE_COBRO',
      ]);
    }
    // Sus horas ya se pueden reservar, pero la clase espera el check.
    const clase = await s.dictar([{ id: s.a, minutos_paquete: 90 }]);
    expect((await s.confirmar(clase)).status).toBe(409);
    expect((await s.revisar(cobro.id)).status).toBe(200);
    expect((await s.confirmar(clase)).status).toBe(200);
    expect(error(await s.conta(`cobros/${cobro.id}/anular`, { motivo: 'Ya usado' }))).toEqual([409, 'PAQUETE_USADO']);
    expect(error(await s.conta(`paquetes/${id}/anular`, { motivo: 'Suelto' }))).toEqual([409, 'PAQUETE_DE_COBRO']);
  });

  it('un anticipo ya gastado no se anula', async () => {
    const deuda = await s.deber(s.a, HORAS[0]);
    const anticipo = await s.cobrarOk({
      ...{ id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '50.00' }], efectivo: '50.00' },
    });
    expect((await s.revisar(anticipo.id)).status).toBe(200);
    await s.cobrarOk({
      ...{ id_estudiante: s.a, renglones: [{ tipo: 'DEUDA', id_partida: deuda.id_partida, importe: '50.00' }] },
      saldo_a_favor: '50.00',
    });
    const { status } = await s.conta(`cobros/${anticipo.id}/anular`, { motivo: 'Ya gastado' });
    expect([status >= 400, status < 500]).toEqual([true, true]);
  });
});

describe('Cerrar el mes entre el cobro y el check', () => {
  it('por revisar exige motivo y después se asienta con otra fecha; observado no deja cerrar', async () => {
    await s.e.ok('post', 'contabilidad/reportes/periodos', { anio: 2027, mes: 3 }, { usuario: s.contador });
    const [{ id }] = await s.e.sql(
      `SELECT id_periodo AS id FROM contabilidad.periodo_contable WHERE codigo = '2027-03'`,
    );
    const cerrar = (cuerpo: Fila = {}) =>
      s.e.llamar('post', `contabilidad/reportes/periodos/${id}/cerrar`, cuerpo, {
        usuario: s.contador,
        clave: clave(),
      });
    const cuerpo = { id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '50.00' }], efectivo: '50.00' };
    const cobro = await s.cobrarOk(cuerpo);
    await s.conta(`cobros/${cobro.id}/observar`, { motivo: 'Falta algo' });
    const observado = await cerrar({ motivo_pendientes: 'Lo vemos después' });
    expect(observado.body.error).toMatchObject({ code: 'DECLARACIONES_PENDIENTES', observadas: 1 });
    await expect(
      s.e.sql(
        `UPDATE contabilidad.periodo_contable SET estado = 'CERRADO', motivo_pendientes = 'x' WHERE id_periodo = $1`,
        [id],
      ),
    ).rejects.toThrow(/observado/);

    const { version_fila } = await s.verCaja(`cobros/${cobro.id}`);
    expect((await s.caja(`cobros/${cobro.id}/corregir`, { ...cuerpo, version_fila })).status).toBe(200);
    const sinMotivo = await cerrar();
    expect(sinMotivo.body.error).toMatchObject({ cobros_por_revisar: 1, field: 'motivo_pendientes' });
    expect((await cerrar({ motivo_pendientes: 'El cajero entrega el lunes' })).status).toBeLessThan(300);

    expect(error(await s.revisar(cobro.id))).toEqual([409, 'PERIODO_CERRADO']);
    expect(error(await s.conta(`cobros/${cobro.id}/observar`, { motivo: 'Ya no' }))).toEqual([409, 'PERIODO_CERRADO']);
    await s.reloj('2027-04-02T09:00:00');
    expect(error(await s.revisar(cobro.id, { fecha_contable: '2027-04-03' }))[0]).toBe(422);
    expect((await s.revisar(cobro.id, { fecha_contable: '2027-04-02' })).body.data).toMatchObject({
      ...{ estado: 'REVISADO', fecha: LUNES, fecha_contable: '2027-04-02' },
    });
  });

  it('no se cobra con fecha de un mes cerrado', async () => {
    await cerrarMes(s, '2027-02-01');
    const cuerpo = { id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '50.00' }], efectivo: '50.00' };
    // Con otra fecha solo cobra contabilidad, y tampoco puede si el mes está cerrado.
    const atrasado = { ...cuerpo, fecha: '2027-02-27' };
    expect(error(await s.cobrar(atrasado))).toEqual([422, 'FECHA_INVALIDA']);
    expect(error(await s.cobrar(atrasado, s.contador))).toEqual([409, 'PERIODO_CERRADO']);
  });
});

describe('Una sola bandeja', () => {
  it('trae todo lo que espera, con lo que puede hacer cada uno, y el check a varios no arrastra errores', async () => {
    const deuda = await s.deber(s.b, HORAS[0]);
    const clase = await s.dictar([{ id: s.a, efectivo: '105.00' }], HORAS[3]);
    const suelto = await s.soloVender(s.b);
    const cobro = await s.cobrarOk({
      ...{ id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '50.00' }] },
      ...{ qr: '50.00', referencia_qr: 'QR-BANDEJA' },
    });
    const propio = await s.cobrarOk(
      { id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '7.00' }], efectivo: '7.00' },
      s.contador,
    );
    const chica = (await s.caja('rebajas', { id_partida: deuda.id_partida, importe: '5.00', motivo: 'Demora' })).body
      .data;
    const grande = (await s.caja('rebajas', { id_partida: deuda.id_partida, importe: '90.00', motivo: 'Beca' })).body
      .data;
    expect([chica.estado, grande.estado]).toEqual(['POR_REVISAR', 'POR_AUTORIZAR']);

    const { resumen, documentos, total } = await s.leer('por-revisar?limite=100');
    expect(total).toBe(6);
    expect(resumen).toMatchObject({
      ...{ COBRO: { cantidad: 2, importe: '57.00' }, CLASE: { cantidad: 1, importe: '105.00' } },
      ...{
        PAQUETE: { cantidad: 1 },
        REBAJA: { cantidad: 2, importe: '95.00' },
        CASTIGO: { cantidad: 0, importe: '0.00' },
      },
    });
    const fila = (tipo: string, id: string) => documentos.find((d: Fila) => d.tipo === tipo && d.id === String(id));
    expect(fila('COBRO', cobro.id)).toMatchObject({
      ...{ numero: cobro.numero, efectivo: '0.00', qr: '50.00', referencia_qr: 'QR-BANDEJA', en_banco: null },
      ...{ concepto: 'Anticipo a cuenta', acciones: ['REVISAR', 'OBSERVAR', 'ANULAR'] },
    });
    expect(fila('COBRO', propio.id).acciones).toEqual([]);
    expect(fila('CLASE', clase.id)).toMatchObject({ efectivo: '105.00', acciones: ['REVISAR', 'OBSERVAR'] });
    expect(fila('REBAJA', grande.id).acciones).toEqual([]);
    const deQuien = await s.leer(`por-revisar?persona=${s.cajero}`);
    expect(deQuien.documentos.map(({ tipo }: Fila) => tipo).sort()).toEqual(['COBRO', 'REBAJA', 'REBAJA']);
    expect((await s.leer('por-revisar?tipo=CLASE,PAQUETE')).documentos).toHaveLength(2);
    expect(
      (await s.e.llamar('get', 'contabilidad/por-revisar?tipo=NADA', undefined, { usuario: s.contador })).status,
    ).toBe(400);

    const lista = documentos.map(({ tipo, id, version_fila }: Fila) => ({ tipo, id, version_fila }));
    const llave = clave();
    const check = () =>
      s.e.ok('post', 'contabilidad/por-revisar/check', { documentos: lista }, { usuario: s.contador, clave: llave });
    const primera = await check();
    expect(primera.hechos.map(({ tipo }: Fila) => tipo).sort()).toEqual(['CLASE', 'COBRO', 'PAQUETE', 'REBAJA']);
    expect(primera.fallidos).toMatchObject([
      { tipo: 'COBRO', id: propio.id, code: 'SEPARACION_DE_FUNCIONES' },
      { tipo: 'REBAJA', id: grande.id, code: 'SEPARACION_DE_FUNCIONES' },
    ]);
    // Repetir el envío no vuelve a asentar.
    expect((await check()).hechos).toHaveLength(4);
    expect(await s.leer('por-revisar')).toMatchObject({ total: 2 });
    expect((await s.leer(`paquetes/${suelto.id}`)).estado).toBe('VIGENTE');
    const viejo = { documentos: [{ tipo: 'COBRO', id: propio.id, version_fila: 77 }] };
    const conVersion = await s.contaOk('por-revisar/check', viejo, s.contador2);
    expect(conVersion.fallidos).toMatchObject([{ code: 'VERSION_DESACTUALIZADA' }]);
    const repetido = { documentos: [viejo.documentos[0], viejo.documentos[0]] };
    expect((await s.conta('por-revisar/check', repetido)).status).toBe(422);
  });

  it('dice si el QR ya está en el extracto, y la conciliación propone el cobro', async () => {
    const cobrar = (referencia_qr: string, importe: string, quien = s.cajero) =>
      s.cobrarOk({ id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe }], qr: importe, referencia_qr }, quien);
    const esta = await cobrar('0073-00451', '10.00');
    const falta = await cobrar('NO-ESTA', '20.00');
    const bandeja = async () =>
      Object.fromEntries(
        (await s.leer('por-revisar?tipo=COBRO')).documentos.map((d: Fila) => [d.referencia_qr, d.en_banco]),
      );
    expect(await bandeja()).toEqual({ '0073-00451': null, 'NO-ESTA': null });
    fijarHoy('2027-03-09T10:00:00-04:00');
    try {
      const cuenta = await crearCuentaBancaria(s.e, s.contador, [QR]);
      await subir(s.e, cuenta, csv([[LUNES, '7300451', 'ABONO QR', 10]]), s.contador, { hasta: '2027-03-08' });
      expect(await bandeja()).toEqual({ '0073-00451': true, 'NO-ESTA': false });
      // El previsto y el real tienen la misma forma y las mismas líneas.
      const antes = await s.leer(`cobros/${esta.id}`);
      expect(antes).toMatchObject({ en_banco: true, asiento: { definitivo: false, fecha: LUNES, total: '10.00' } });
      expect(antes.asiento.lineas).toMatchObject([
        { concepto: 'BANCO_QR', debe: '10.00', haber: '0.00' },
        { concepto: 'SALDO_A_FAVOR', debe: '0.00', haber: '10.00' },
      ]);
      // El extracto ya cubre toda la espera y el pago no está: se observa, solo o entre varios.
      expect(error(await s.revisar(falta.id))).toEqual([409, 'QR_NO_ESTA_EN_EL_BANCO']);
      const suyo = await s.leer(`cobros/${falta.id}`);
      expect(suyo).toMatchObject({ en_banco: false, acciones: ['OBSERVAR', 'ANULAR'] });
      const clase = await s.dictar([{ id: s.b, qr: '105.00', referencia_qr: 'TAMPOCO' }]);
      const documentos = [
        { tipo: 'COBRO', id: falta.id, version_fila: suyo.version_fila },
        { tipo: 'CLASE', id: clase.id, version_fila: clase.version_fila },
      ];
      const { data } = (await s.conta('por-revisar/check', { documentos })).body;
      expect(data.hechos).toEqual([]);
      expect(data.fallidos.map(({ code }: Fila) => code)).toEqual(['QR_NO_ESTA_EN_EL_BANCO', 'QR_NO_ESTA_EN_EL_BANCO']);
      expect((await s.conta(`cobros/${falta.id}/observar`, { motivo: 'No llegó' })).status).toBe(200);
      const propuestas = (vista: string) =>
        s.e.ok('get', `${CONC}/cuentas/${cuenta}/propuestas?vista=${vista}`, undefined, { usuario: s.contador });
      expect((await propuestas('PROBABLE')).filas).toMatchObject([{ tipo: 'POR_CONFIRMAR' }]);
      expect((await s.revisar(esta.id)).status).toBe(200);
      const despues = await s.leer(`cobros/${esta.id}`);
      expect(despues.asiento).toMatchObject({
        definitivo: true,
        total: '10.00',
        lineas: antes.asiento.lineas.map((l: Fila) => ({ concepto: l.concepto, debe: l.debe, haber: l.haber })),
      });
      expect((await propuestas('SEGURO')).filas).toMatchObject([{ banco: [{ importe: '10.00' }] }]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('lista lo ya revisado de cada tipo, con quién dio el check y cuándo', async () => {
    const { id_partida, id: idClase } = await s.deber(s.a, HORAS[0]);
    const cobro = await s.cobrarOk({
      id_estudiante: s.a,
      renglones: [{ tipo: 'DEUDA', id_partida, importe: '50.00', rebaja: { importe: '5.00', motivo: 'Hermanos' } }],
      efectivo: '50.00',
    });
    const sola = (await s.caja('rebajas', { id_partida, importe: '4.00', motivo: 'Convenio' })).body.data;
    await s.revisar(cobro.id);
    await s.conta(`rebajas/${sola.id}/revisar`, { version_fila: sola.version_fila });
    const castigo = (
      await s.conta('castigos', { id_estudiante: s.a, partidas: [{ id_partida, importe: '46.00' }], motivo: 'No paga' })
    ).body.data;
    expect((await s.conta(`castigos/${castigo.id}/aprobar`, {}, s.direccion)).status).toBe(200);
    const pendiente = await s.cobrarOk({
      id_estudiante: s.b,
      renglones: [{ tipo: 'ANTICIPO', importe: '9.00' }],
      efectivo: '9.00',
    });
    const { total, resumen, documentos } = await s.leer('por-revisar?estado=REVISADO');
    // La rebaja que entró con su cobro no sale aparte.
    expect(total).toBe(4);
    expect(resumen).toMatchObject({
      COBRO: { cantidad: 1, importe: '50.00' },
      REBAJA: { cantidad: 1, importe: '4.00' },
    });
    expect(documentos.map(({ tipo, id }: Fila) => [tipo, id])).toEqual([
      ['CASTIGO', castigo.id],
      ['REBAJA', sola.id],
      ['COBRO', cobro.id],
      ['CLASE', idClase],
    ]);
    for (const { revisado } of documentos) {
      expect(revisado).toEqual({ por: expect.any(String), en: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/) });
      expect(revisado.por).not.toBe('');
    }
    const porRevisar = await s.leer('por-revisar');
    expect(porRevisar.documentos).toMatchObject([{ id: pendiente.id, revisado: null }]);
    const malo = await s.e.llamar('get', 'contabilidad/por-revisar?estado=x', undefined, { usuario: s.contador });
    expect(malo.status).toBe(400);
  });
});
