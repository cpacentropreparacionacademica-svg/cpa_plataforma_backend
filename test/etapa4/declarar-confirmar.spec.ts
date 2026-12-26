import { clave, LUNES } from '../etapa3/agenda';
import { cerrarMes, Cobros, crearCobros, error } from './cobros';

jest.setTimeout(240000);

let s: Cobros;
beforeEach(async () => {
  s = await crearCobros('confirmar');
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});

describe('Declarar al cerrar', () => {
  it('lo que no cuadra al centavo no cierra la clase; cobrar de menos es deuda, nunca descuento', async () => {
    const [a] = s.alumnos;
    const respuestas = await s.dictar([{ id: a }], {
      soloCerrar: async (cerrar) => {
        const vacia = await cerrar();
        return [vacia];
      },
    });
    expect(error((respuestas as never)[0])).toEqual([422, 'DECLARACION_NO_CUADRA']);
    const [{ estado }] = await s.e.sql(`SELECT estado FROM servicios_educativos.cita`);
    expect(estado).toBe('EN_CURSO');
    expect(await s.e.sql(`SELECT 1 FROM contabilidad.declaracion_cobro`)).toEqual([]);
  });

  it.each([
    [{ efectivo: '104.99' }, 422, 'DECLARACION_NO_CUADRA'],
    [{ efectivo: '105.01' }, 422, 'DECLARACION_NO_CUADRA'],
    [{ efectivo: '0.01', debe: '104.99' }, 200, undefined],
    [{ qr: '105.00' }, 400, 'DATO_OBLIGATORIO'],
    [{ minutos_paquete: 90 }, 422, 'SALDO_PAQUETE_INSUFICIENTE'],
  ])('%j → %i %s', async (pago, status, codigo) => {
    const respuesta = await s.dictar([{ id: s.alumnos[0], ...pago }], { soloCerrar: (cerrar) => cerrar() });
    expect(error(respuesta as never)).toEqual([status, codigo]);
  });

  it('un comprobante de QR no respalda dos clases, aunque se escriba distinto', async () => {
    const [a, b] = s.alumnos;
    await s.dictar([{ id: a, qr: '105.00', referencia_qr: 'ab-123' }]);
    const repetida = await s.dictar([{ id: b, qr: '105.00', referencia_qr: ' AB 123' }], {
      ...{ inicio: '17:00', fin: '18:30' },
      soloCerrar: (cerrar) => cerrar(),
    });
    expect(error(repetida as never)).toEqual([409, 'REFERENCIA_QR_REPETIDA']);
  });
});

describe('Bandeja del contador', () => {
  it('el asiento propuesto es el que nace, una sola vez, con número y a la fecha de la clase', async () => {
    const [a, b] = s.alumnos;
    const declarada = await s.dictar([
      { id: a, efectivo: '60.00', debe: '45.00' },
      { id: b, qr: '105.00', referencia_qr: 'QR-9' },
    ]);
    expect(declarada).toMatchObject({
      numero: 'DC-2027-0001',
      estado: 'POR_CONFIRMAR',
      acciones: ['CONTAR', 'CONFIRMAR', 'OBSERVAR'],
      asiento_propuesto: { fecha: LUNES, contado: false, total: '210.00' },
    });
    const bandeja = await s.leer('declaraciones?estado=POR_CONFIRMAR');
    expect(bandeja).toMatchObject({ total: 1, resumen: { por_confirmar: 1, observadas: 0 } });
    expect(Object.values(bandeja.cuentas)).not.toContain(null);
    expect(await s.e.sql(`SELECT 1 FROM contabilidad.transaccion WHERE fecha_transaccion >= '2027-01-01'`)).toEqual([]);

    const { status, body } = await s.confirmar(declarada);
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ estado: 'CONFIRMADA', numero_asiento: 'AS-2027-0001', fecha_contable: LUNES });
    const movimientos = await s.e.sql(
      `SELECT codigo_cuenta AS cuenta, debe::text, haber::text FROM contabilidad.v_movimiento_contable WHERE fecha_transaccion >= '2027-01-01' ORDER BY id_movimiento`,
    );
    expect(movimientos).toEqual(
      declarada.asiento_propuesto.lineas.map(({ cuenta, debe, haber }: never) => ({
        cuenta: (cuenta as { codigo: string }).codigo,
        debe,
        haber,
      })),
    );
    expect(await s.saldo(`1.1.02.01.E${a}`)).toBe('45.00');
    expect(error(await s.confirmar(body.data))).toEqual([409, 'TRANSICION_NO_PERMITIDA']);
  });

  it('el QR que no aparece se observa; el tutor corrige y conserva el número', async () => {
    const [a] = s.alumnos;
    const declarada = await s.dictar([{ id: a, qr: '105.00', referencia_qr: 'QR-1' }]);
    expect(error(await s.confirmar(declarada, { qr_recibido: '0.00' }))).toEqual([422, 'QR_NO_COINCIDE']);
    const observada = await s.contaOk(`declaraciones/${declarada.id}/observar`, {
      ...{ version_fila: declarada.version_fila, motivo: 'El QR no está en el banco' },
    });
    expect(observada).toMatchObject({ estado: 'OBSERVADA', observacion: 'El QR no está en el banco' });
    const cita = await s.e.ok('get', `tutor/citas/${declarada.id_cita}`, undefined, { usuario: s.ana });
    expect(cita).toMatchObject({ estado: 'OBSERVADA', acciones: ['CORREGIR'] });
    await s.e.ok(
      'post',
      `tutor/citas/${declarada.id_cita}/corregir`,
      { version: cita.version, alumnos: [{ id: a, falta: false, qr: '100.00', referencia_qr: 'QR-1', debe: '5.00' }] },
      { usuario: s.ana, clave: clave() },
    );
    const corregida = await s.declaracion(declarada.id_cita);
    expect(corregida).toMatchObject({ numero: declarada.numero, version: 2, estado: 'POR_CONFIRMAR' });
    // Con la versión anterior a la vista ya no se confirma.
    const vieja = await s.confirmar(declarada);
    expect(error(vieja)).toEqual([409, 'VERSION_DESACTUALIZADA']);
    expect(vieja.body.error.actual.version).toBe(2);
    expect((await s.confirmar(corregida)).status).toBe(200);
    const historial = await s.leer(`declaraciones/${declarada.id}/historial`);
    expect(historial.eventos.map(({ tipo }: { tipo: string }) => tipo)).toEqual([
      ...['DECLARADA', 'OBSERVADA', 'CORREGIDA', 'CONFIRMADA'],
    ]);
    expect(historial.versiones).toHaveLength(2);
  });

  it('sin contar no se confirma; lo contado se guarda y sirve después', async () => {
    const declarada = await s.dictar([{ id: s.alumnos[0], efectivo: '105.00' }]);
    const sin = { version_fila: declarada.version_fila };
    expect(error(await s.conta(`declaraciones/${declarada.id}/confirmar`, sin))).toEqual([422, 'FALTA_CONTAR']);
    const contada = await s.e.ok(
      'put',
      `contabilidad/declaraciones/${declarada.id}/recibido`,
      { ...sin, efectivo_recibido: '100.00', qr_recibido: '0' },
      { usuario: s.contador },
    );
    expect(contada.asiento_propuesto.lineas).toContainEqual(
      expect.objectContaining({ concepto: 'CXC_TUTOR', debe: '5.00' }),
    );
    await s.contaOk(`declaraciones/${declarada.id}/confirmar`, {
      ...{ version_fila: contada.version_fila, motivo_diferencia: 'Faltó un billete' },
    });
    expect(await s.saldo(`1.1.02.02.T${s.tutorAna}`)).toBe('5.00');
  });

  it('el faltante lo debe el tutor, el sobrante es ingreso, y el tutor ve lo suyo', async () => {
    const [a, b] = s.alumnos;
    const primera = await s.dictar([{ id: a, efectivo: '105.00' }]);
    const suyo = () => s.e.ok('get', 'tutor/efectivo', undefined, { usuario: s.ana });
    expect(await suyo()).toMatchObject({ por_rendir: '105.00', faltante: '0.00', clases: [{ efectivo: '105.00' }] });
    await s.confirmar(primera, { efectivo_recibido: '85.50' });
    const segunda = await s.dictar([{ id: b, efectivo: '105.00' }], { inicio: '17:00', fin: '18:30' });
    await s.confirmar(segunda, { efectivo_recibido: '105.10' });
    expect(await s.saldo('4.2.02.001')).toBe('0.10');
    expect(await suyo()).toMatchObject({ por_rendir: '0.00', faltante: '19.50', faltantes: [{ saldo: '19.50' }] });
    expect(await s.leer('rendicion')).toMatchObject({ totales: { por_rendir: '0.00', faltante: '19.50' } });

    expect(error(await s.conta(`rendicion/${s.tutorAna}/cobros`, { efectivo: '20.00' }))).toEqual([
      ...[422, 'PAGO_MAYOR_A_LA_DEUDA'],
    ]);
    await s.contaOk(`rendicion/${s.tutorAna}/cobros`, { efectivo: '9.50' });
    expect(await s.saldo(`1.1.02.02.T${s.tutorAna}`)).toBe('10.00');
    // Con parte ya entregada, la confirmación no se deshace sin anular antes esa entrega.
    expect(error(await s.conta(`declaraciones/${primera.id}/devolver`, { motivo: 'Se contó mal' }))).toEqual([
      ...[409, 'DOCUMENTO_CON_COBROS'],
    ]);
  });

  it('quien declaró no confirma, ni el tutor lo suyo, ni administración nada', async () => {
    const declarada = await s.dictar([{ id: s.alumnos[0], efectivo: '105.00' }]);
    await s.e.sql(
      `INSERT INTO seguridad.usuario_rol (id_persona, id_rol) SELECT $1, id_rol FROM seguridad.rol WHERE codigo = 'CONTADOR'`,
      [s.ana],
    );
    expect(error(await s.confirmar(declarada, {}, s.ana))).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
    expect((await s.leer(`declaraciones/${declarada.id}`, s.ana)).acciones).toEqual([]);
    expect((await s.confirmar(declarada, {}, s.administracion)).status).toBe(403);
    expect((await s.leer(`declaraciones/${declarada.id}`, s.administracion)).acciones).toEqual([]);
    expect((await s.e.llamar('get', 'contabilidad/declaraciones', undefined, { usuario: s.beto })).status).toBe(403);
  });

  it('varias a la vez: todas o ninguna, y dice cuál falla', async () => {
    const una = await s.dictar([{ id: s.alumnos[0], efectivo: '105.00' }]);
    const otra = await s.dictar([{ id: s.alumnos[1], qr: '105.00', referencia_qr: 'Z1' }], {
      inicio: '17:00',
      fin: '18:30',
    });
    const pedir = (qr: string) =>
      s.conta('declaraciones/confirmar', {
        declaraciones: [
          { id: una.id, version_fila: una.version_fila, efectivo_recibido: '105.00', qr_recibido: '0' },
          { id: otra.id, version_fila: otra.version_fila, efectivo_recibido: '0', qr_recibido: qr },
        ],
      });
    const mala = await pedir('100.00');
    expect([...error(mala), mala.body.error.index]).toEqual([422, 'QR_NO_COINCIDE', 1]);
    expect(await s.e.sql(`SELECT 1 FROM contabilidad.transaccion WHERE fecha_transaccion >= '2027-01-01'`)).toEqual([]);
    expect((await pedir('105.00')).body.data.confirmadas).toBe(2);
    expect(await s.saldo('4.1.01.001')).toBe('210.00');
  });

  it('dos contadores a la vez, y el mismo envío repetido: un solo asiento', async () => {
    const declarada = await s.dictar([{ id: s.alumnos[0], efectivo: '105.00' }]);
    const resultados = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((i) => s.confirmar(declarada, {}, i % 2 ? s.contador : s.contador2)),
    );
    expect(resultados.map(({ status }) => status).sort()).toEqual([200, 409, 409, 409, 409, 409]);
    const otra = await s.dictar([{ id: s.alumnos[0], efectivo: '105.00' }], { inicio: '17:00', fin: '18:30' });
    const misma = clave();
    const cuerpo = { version_fila: otra.version_fila, efectivo_recibido: '105.00', qr_recibido: '0' };
    const enviar = () =>
      s.e.llamar('post', `contabilidad/declaraciones/${otra.id}/confirmar`, cuerpo, {
        usuario: s.contador,
        clave: misma,
      });
    const repetidos = await Promise.all([enviar(), enviar(), enviar()]);
    expect(repetidos.map(({ body }) => body.data?.numero_asiento)).toEqual(Array(3).fill('AS-2027-0002'));
    expect(
      await s.e.sql(`SELECT count(*)::int AS n FROM contabilidad.transaccion WHERE fecha_transaccion >= '2027-01-01'`),
    ).toEqual([{ n: 2 }]);
  });

  it('con el mes cerrado no se confirma en él, pero sí con fecha contable posterior', async () => {
    const declarada = await s.dictar([{ id: s.alumnos[0], efectivo: '105.00' }], { fecha: '2027-03-31' });
    await s.reloj('2027-04-02T09:00:00');
    await cerrarMes(s, '2027-03-01');
    expect(error(await s.confirmar(declarada))).toEqual([409, 'PERIODO_CERRADO']);
    expect(error(await s.confirmar(declarada, { fecha_contable: '2027-03-30' }))).toEqual([422, 'FECHA_INVALIDA']);
    expect(error(await s.confirmar(declarada, { fecha_contable: '2027-04-03' }))).toEqual([422, 'FECHA_INVALIDA']);
    const { body } = await s.confirmar(declarada, { fecha_contable: '2027-04-01' });
    expect(body.data).toMatchObject({ estado: 'CONFIRMADA', fecha: '2027-03-31', fecha_contable: '2027-04-01' });
  });

  it('el descuento autorizado va a su cuenta y no al bolsillo de nadie', async () => {
    await s.reloj(`${LUNES}T08:00:00`);
    const cita = await s.crear();
    await s.e.ok(
      'put',
      `agenda/citas/${cita.id_cita}/descuentos`,
      { version: 1, id_estudiante: s.alumnos[0], monto: '10.05', motivo: 'Hermanos' },
      { usuario: s.administracion },
    );
    await s.reloj(`${LUNES}T15:00:00`);
    const tutor = () => ({ usuario: s.ana, clave: clave() });
    await s.e.ok('post', `tutor/citas/${cita.id_cita}/iniciar`, { version: 2 }, tutor());
    await s.reloj(`${LUNES}T16:30:00`);
    const cerrar = (efectivo: string) =>
      s.e.llamar(
        'post',
        `tutor/citas/${cita.id_cita}/cerrar`,
        { version: 3, alumnos: [{ id: s.alumnos[0], falta: false, efectivo }] },
        tutor(),
      );
    expect(error(await cerrar('105.00'))).toEqual([422, 'DECLARACION_NO_CUADRA']);
    expect((await cerrar('94.95')).status).toBe(200);
    expect((await s.confirmar(await s.declaracion(cita.id_cita))).status).toBe(200);
    expect([await s.saldo('4.4.001'), await s.saldo('4.1.01.001'), await s.saldo('1.1.01.001')]).toEqual([
      ...['-10.05', '105.00', '94.95'],
    ]);
  });
});
