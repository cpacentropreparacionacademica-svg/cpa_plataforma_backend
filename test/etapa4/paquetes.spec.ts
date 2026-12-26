import { clave, LUNES } from '../etapa3/agenda';
import { Cobros, crearCobros, error } from './cobros';

jest.setTimeout(240000);

let s: Cobros;
beforeEach(async () => {
  s = await crearCobros('paquetes');
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});
const paquete = async (id: string) => s.leer(`paquetes/${id}`);
const diferido = () => s.saldo(`2.1.06.E${s.alumnos[0]}`);

describe('Paquetes por horas', () => {
  it('vender es un pasivo; se reserva al cerrar, se consume al confirmar y todo se restituye al anular', async () => {
    const [a] = s.alumnos;
    // Bs 100 entre 7 horas: el centavo que sobra no se pierde.
    const vendido = await s.vender(a, { minutos: 420, precio: '100.00', efectivo: '60.00', debe: '40.00' });
    expect(vendido).toMatchObject({
      numero: 'PQ-2027-0001',
      disponibles: 420,
      vence: '2027-08-28',
      por_usar: '100.00',
    });
    expect([await diferido(), await s.saldo('4.1.01.001')]).toEqual(['100.00', '0.00']);

    const declarada = await s.dictar([{ id: a, minutos_paquete: 90 }]);
    expect(declarada.alumnos[0]).toMatchObject({ valor_paquete: '105.00', costo_paquete: '21.43' });
    expect(await paquete(vendido.id)).toMatchObject({ reservados: 90, usados: 0, disponibles: 330 });
    const confirmada = (await s.confirmar(declarada)).body.data;
    expect(await paquete(vendido.id)).toMatchObject({ reservados: 0, usados: 90, por_usar: '78.57' });
    // El ingreso es lo que costaron esas horas, no la tarifa del día.
    expect([await diferido(), await s.saldo('4.1.01.001')]).toEqual(['78.57', '21.43']);
    expect(error(await s.conta(`paquetes/${vendido.id}/anular`, { motivo: 'Se arrepintió' }))).toEqual([
      ...[409, 'PAQUETE_USADO'],
    ]);

    const devuelta = await s.contaOk(`declaraciones/${declarada.id}/devolver`, { motivo: 'Era otro alumno' });
    expect(devuelta).toMatchObject({ estado: 'POR_CONFIRMAR', numero_asiento: null, efectivo_recibido: null });
    expect(await paquete(vendido.id)).toMatchObject({ reservados: 90, usados: 0, por_usar: '100.00' });
    expect((await s.e.sql(`SELECT estado FROM servicios_educativos.cita`))[0].estado).toBe('POR_CONFIRMAR');
    await s.cuadra();
    expect((await s.confirmar(devuelta)).status).toBe(200);
    const { kardex } = await paquete(vendido.id);
    expect(kardex.map(({ tipo }: { tipo: string }) => tipo)).toEqual([
      ...['COMPRA', 'RESERVA', 'CONSUMO', 'DEVOLUCION', 'CONSUMO'],
    ]);
    expect(kardex.at(-1)).toMatchObject({ saldo_minutos: 330, reservados: 0 });
    expect(confirmada.numero_asiento).toBe('AS-2027-0002');
  });

  it('el libro diario también lo deshace todo: es el mismo proceso', async () => {
    const [a] = s.alumnos;
    await s.vender(a);
    const declarada = await s.dictar([{ id: a, minutos_paquete: 60, qr: '35.00', referencia_qr: 'Q-1' }]);
    const { id_asiento } = (await s.confirmar(declarada)).body.data;
    await s.contaOk(`transaccion/${id_asiento}/revert`, { motivo: 'Error' });
    expect(await s.declaracion(declarada.id_cita)).toMatchObject({ estado: 'POR_CONFIRMAR' });
    expect(error(await s.conta(`transaccion/${id_asiento}/revert`, { motivo: 'Otra vez' }))[0]).toBe(409);
  });

  it('dos cierres a la vez no gastan el último minuto', async () => {
    const [a, b] = s.alumnos;
    await s.vender(a, { minutos: 120, precio: '80.00', efectivo: '80.00' });
    // El mismo alumno, dos clases seguidas que se cierran al mismo tiempo.
    const cerrar: Array<() => Promise<never>> = [];
    for (const [tutor, inicio, fin] of [
      ['ana', '10:00', '11:30'],
      ['beto', '11:30', '13:00'],
    ] as const) {
      await s.dictar([{ id: a, minutos_paquete: 90 }], {
        ...{ tutor, inicio, fin, aula: tutor === 'ana' ? s.aula : s.aula2 },
        soloCerrar: async (accion) => cerrar.push(accion as () => Promise<never>),
      });
    }
    const respuestas = await Promise.all(cerrar.map((accion) => accion()));
    expect(respuestas.map(error).sort()).toEqual([
      [200, undefined],
      [422, 'SALDO_PAQUETE_INSUFICIENTE'],
    ]);
    expect(await s.leer('paquetes')).toMatchObject({ totales: { minutos_disponibles: 30 } });
    // El paquete es de un solo alumno.
    const ajeno = await s.dictar([{ id: b, minutos_paquete: 30, efectivo: '70.00' }], {
      ...{ inicio: '17:00', fin: '18:30' },
      soloCerrar: (accion) => accion(),
    });
    expect(error(ajeno as never)).toEqual([422, 'SALDO_PAQUETE_INSUFICIENTE']);
  });

  it('usa primero lo que vence antes, y el tutor ve el saldo', async () => {
    const [a] = s.alumnos;
    const largo = await s.vender(a, { vence: '2027-12-31' });
    const corto = await s.vender(a, { minutos: 60, precio: '60.00', efectivo: '60.00', vence: '2027-03-10' });
    await s.dictar([{ id: a, minutos_paquete: 90 }]);
    expect([(await paquete(corto.id)).reservados, (await paquete(largo.id)).reservados]).toEqual([60, 30]);
    const mio = await s.e.ok('get', `tutor/estudiantes/${a}`, undefined, { usuario: s.ana });
    expect(mio.saldo_paquete_minutos).toBe(570);
  });

  it('vencido no sirve para clases posteriores, sí para las de antes; las horas se dan por vencidas o se prorrogan', async () => {
    const [a] = s.alumnos;
    const vendido = await s.vender(a, { minutos: 120, precio: '90.00', efectivo: '90.00', vence: '2027-03-05' });
    const declarada = await s.dictar([{ id: a, minutos_paquete: 60, debe: '35.00' }]);
    expect(error(await s.conta('paquetes/vencer', { paquetes: [vendido.id] }))).toEqual([409, 'PAQUETE_SIN_VENCER']);
    await s.reloj('2027-03-08T09:00:00');
    expect(await paquete(vendido.id)).toMatchObject({ estado: 'VENCIDO', disponibles: 0 });
    const tarde = await s.dictar([{ id: a, minutos_paquete: 60, debe: '35.00' }], {
      ...{ fecha: '2027-03-08' },
      soloCerrar: (accion) => accion(),
    });
    expect(error(tarde as never)).toEqual([422, 'SALDO_PAQUETE_INSUFICIENTE']);
    await s.contaOk('paquetes/vencer', { paquetes: [vendido.id] });
    expect(await s.saldo('4.1.03.001')).toBe('45.00');
    // La clase del día 1 conserva su reserva.
    expect((await s.confirmar(declarada)).status).toBe(200);
    expect(await paquete(vendido.id)).toMatchObject({ usados: 60, vencidos: 60, por_usar: '0.00', estado: 'AGOTADO' });

    const otro = await s.vender(a, { minutos: 60, precio: '50.00', efectivo: '50.00', vence: '2027-03-09' });
    await s.reloj('2027-03-12T09:00:00');
    expect(error(await s.conta(`paquetes/${otro.id}/prorrogar`, { vence: '2027-03-09', motivo: 'Viaje' }))[0]).toBe(
      422,
    );
    const prorrogado = await s.contaOk(`paquetes/${otro.id}/prorrogar`, { vence: '2027-04-30', motivo: 'Viaje' });
    expect(prorrogado).toMatchObject({ estado: 'VIGENTE', disponibles: 60 });
  });

  it('del catálogo toma horas y precio, y lo pagado debe sumar; anular lo deja en cero y libera el QR', async () => {
    const [a] = s.alumnos;
    const [{ id_paquete }] = await s.e.sql(
      `INSERT INTO servicios_educativos.paquetes_producto_educativo (nombre_paquete, cantidad_horas_paquete, precio_paquete, vigencia_dias)
       VALUES ('Diez horas', 10, 600, 0) RETURNING id_paquete`,
    );
    const pedir = (datos: object) =>
      s.conta('paquetes', { id_estudiante: a, id_paquete: String(id_paquete), ...datos });
    expect(error(await pedir({ efectivo: '599.99' }))).toEqual([422, 'PAGO_NO_CUADRA']);
    expect(error(await pedir({ precio: '500.00', efectivo: '500.00' }))).toEqual([422, 'REGLA_NO_CUMPLIDA']);
    expect(error(await pedir({ qr: '600.00' }))).toEqual([400, 'DATO_OBLIGATORIO']);
    const { body } = await pedir({ qr: '600.00', referencia_qr: 'P-1' });
    expect(body.data).toMatchObject({ nombre: 'Diez horas', minutos: 600, vence: null });
    expect(error(await pedir({ qr: '600.00', referencia_qr: 'p1' }))).toEqual([409, 'REFERENCIA_QR_REPETIDA']);
    const anulado = await s.contaOk(`paquetes/${body.data.id}/anular`, { motivo: 'Se cobró dos veces' });
    expect(anulado).toMatchObject({ estado: 'ANULADO', disponibles: 0, por_usar: '0.00' });
    expect(await diferido()).toBe('0.00');
    expect((await pedir({ qr: '600.00', referencia_qr: 'P-1' })).status).toBe(201);
  });

  it('la misma venta enviada dos veces es una; sin clave no se vende', async () => {
    const cuerpo = { id_estudiante: s.alumnos[0], minutos: 60, precio: '50.00', efectivo: '50.00' };
    const misma = clave();
    const enviar = () => s.e.llamar('post', 'contabilidad/paquetes', cuerpo, { usuario: s.contador, clave: misma });
    const ids = (await Promise.all([enviar(), enviar(), enviar()])).map(({ body }) => body.data?.numero);
    expect(new Set(ids)).toEqual(new Set(['PQ-2027-0001']));
    const sin = await s.e.llamar('post', 'contabilidad/paquetes', cuerpo, { usuario: s.contador });
    expect(error(sin)).toEqual([400, 'DATO_OBLIGATORIO']);
  });

  it('la base rechaza escribir un auxiliar a mano', async () => {
    const { id } = await s.vender(s.alumnos[0]);
    for (const consulta of [
      `UPDATE contabilidad.paquete_alumno SET usados = 60, valor_usado = 50 WHERE id_paquete_alumno = ${id}`,
      `UPDATE contabilidad.paquete_alumno SET minutos = 9999 WHERE id_paquete_alumno = ${id}`,
      `DELETE FROM contabilidad.paquete_movimiento`,
      `INSERT INTO contabilidad.paquete_movimiento (id_paquete_alumno, tipo, minutos, fecha) VALUES (${id}, 'VENCIMIENTO', 60, '${LUNES}')`,
    ]) {
      await expect(s.e.sql(consulta)).rejects.toThrow();
    }
  });
});
