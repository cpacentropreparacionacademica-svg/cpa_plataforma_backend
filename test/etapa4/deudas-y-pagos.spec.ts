import type { Fila } from '../etapa1/entorno';
import { clave, LUNES } from '../etapa3/agenda';
import { cerrarMes, Cobros, crearCobros, error } from './cobros';

jest.setTimeout(240000);

let s: Cobros;
beforeEach(async () => {
  s = await crearCobros('deudas');
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});
const confirmada = async (...datos: Parameters<Cobros['dictar']>) =>
  (await s.confirmar(await s.dictar(...datos))).body.data;

describe('Deuda del alumno', () => {
  it('nace al confirmar, se paga por partes, primero lo más antiguo, y el estado de cuenta lo cuenta', async () => {
    const [a] = s.alumnos;
    const declarada = await s.dictar([{ id: a, debe: '105.00' }]);
    expect(await s.leer('deudas')).toMatchObject({ total: 0 });
    await s.confirmar(declarada);
    await confirmada([{ id: a, efectivo: '5.00', debe: '100.00' }], { fecha: '2027-04-20' });
    await s.reloj('2027-05-05T09:00:00');
    expect(await s.leer('deudas')).toMatchObject({
      total: 1,
      totales: { saldo: '205.00', de_0_a_30: '100.00', de_31_a_60: '0.00', de_61_a_90: '105.00' },
      alumnos: [{ id: a, dias: 65, desde: LUNES }],
    });
    const recibo = await s.contaOk(`deudas/${a}/cobros`, { efectivo: '100.00', qr: '15.50', referencia_qr: 'RR-1' });
    expect(recibo).toMatchObject({ numero: 'RC-2027-0001', anulado: false });
    expect(recibo.aplicado).toEqual([
      { documento: 'DC-2027-0001', fecha: LUNES, importe: '105.00', saldo: '0.00' },
      { documento: 'DC-2027-0002', fecha: '2027-04-20', importe: '10.50', saldo: '89.50' },
    ]);
    const cuenta = await s.leer(`deudas/${a}`);
    expect(cuenta).toMatchObject({ saldo: '89.50', pendientes: [{ documento: 'DC-2027-0002', saldo: '89.50' }] });
    expect(cuenta.movimientos.map(({ documento, saldo }: never) => [documento, saldo])).toEqual([
      ['DC-2027-0001', '105.00'],
      ['DC-2027-0002', '205.00'],
      ['RC-2027-0001', '89.50'],
    ]);
    // Deshacer la clase con cobros encima exige anular antes el recibo.
    const volver = () => s.conta(`declaraciones/${declarada.id}/devolver`, { motivo: 'No era esa clase' });
    expect(error(await volver())).toEqual([409, 'DOCUMENTO_CON_COBROS']);
    await s.contaOk(`recibos/${recibo.id}/anular`, { motivo: 'Cheque sin fondos' });
    expect((await s.leer(`deudas/${a}`)).saldo).toBe('205.00');
    expect((await volver()).status).toBe(200);
    expect((await s.leer(`deudas/${a}`)).saldo).toBe('100.00');
  });

  it('cerrar y abrir el año no es un abono ni un cargo del alumno', async () => {
    const [a] = s.alumnos;
    await confirmada([{ id: a, debe: '105.00' }]);
    const antes = await s.leer(`deudas/${a}`);
    // Como hace el cierre de gestión: el saldo sale de la cuenta y vuelve a entrar, sin tocar las partidas.
    await s.e.db.transaction(async (m) => {
      await m.query(`ALTER TABLE contabilidad.transaccion_movimiento_cuenta DISABLE TRIGGER trg_movimiento_a_partida`);
      for (const [glosa, haber, debe] of [
        ['Cierre de balance', 105, 0],
        ['Apertura', 0, 105],
      ]) {
        const [{ id }] = await m.query(
          `INSERT INTO contabilidad.transaccion (tipo_transaccion, fecha_transaccion, glosa) VALUES ('GENERAL', $1, $2) RETURNING id_transaccion AS id`,
          [LUNES, glosa],
        );
        await m.query(
          `INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber)
           SELECT $1::bigint, id_cuenta, $2::numeric, $3::numeric FROM contabilidad.cuenta WHERE codigo = $4
           UNION ALL SELECT $1::bigint, id_cuenta, $3::numeric, $2::numeric FROM contabilidad.cuenta WHERE codigo = '1.1.01.001'`,
          [id, debe, haber, `1.1.02.01.E${a}`],
        );
      }
      await m.query(`SET CONSTRAINTS ALL IMMEDIATE`);
      await m.query(`ALTER TABLE contabilidad.transaccion_movimiento_cuenta ENABLE TRIGGER trg_movimiento_a_partida`);
    });
    expect(await s.leer(`deudas/${a}`)).toEqual(antes);
    await s.contaOk(`deudas/${a}/cobros`, { efectivo: '5.00' });
    expect((await s.leer(`deudas/${a}`)).movimientos.map(({ saldo }: Fila) => saldo)).toEqual(['105.00', '100.00']);
  });

  it('se elige qué documento pagar; ni un centavo de más', async () => {
    const [a] = s.alumnos;
    await confirmada([{ id: a, debe: '105.00' }]);
    await confirmada([{ id: a, debe: '105.00' }], { inicio: '17:00', fin: '18:30' });
    const [, segunda] = (await s.leer(`deudas/${a}`)).pendientes;
    const pagar = (cuerpo: object) => s.conta(`deudas/${a}/cobros`, cuerpo as never);
    expect(error(await pagar({ efectivo: '210.01' }))).toEqual([422, 'PAGO_MAYOR_A_LA_DEUDA']);
    const aplicar = (importe: string) => [{ id_partida: segunda.id, importe }];
    expect(error(await pagar({ efectivo: '50.00', aplicar: aplicar('49.99') }))).toEqual([422, 'PAGO_NO_CUADRA']);
    expect(error(await pagar({ efectivo: '106.00', aplicar: aplicar('106.00') }))).toEqual([
      ...[422, 'PAGO_MAYOR_A_LA_DEUDA'],
    ]);
    expect((await pagar({ efectivo: '50.00', aplicar: aplicar('50.00') })).status).toBe(201);
    expect((await s.leer(`deudas/${a}`)).pendientes.map(({ saldo }: { saldo: string }) => saldo)).toEqual([
      '105.00',
      '55.00',
    ]);
  });

  it('dos cobros a la vez no pagan la misma deuda dos veces', async () => {
    const [a] = s.alumnos;
    await confirmada([{ id: a, debe: '105.00' }]);
    const pagos = await Promise.all(
      [1, 2, 3, 4].map(() => s.conta(`deudas/${a}/cobros`, { efectivo: '105.00', es_otra: true })),
    );
    expect(pagos.map(({ status }) => status).sort()).toEqual([201, 409, 409, 409]);
    expect((await s.leer(`deudas/${a}`)).saldo).toBe('0.00');
  });
});

describe('Falta y cancelación tardía', () => {
  it('«nadie vino» y «todos en falta» llegan a la bandeja con el 50 % y pagan al tutor el 50 %', async () => {
    const [a, b] = s.alumnos;
    const todos = await s.dictar([{ id: a, falta: true, debe: '52.50' }]);
    expect(todos).toMatchObject({ origen: 'FALTA', alumnos: [{ falta: true, precio: '52.50', debe: '52.50' }] });
    await s.reloj(`${LUNES}T17:00:00`);
    const cita = await s.crear({ alumnos: [b], hora_inicio: '17:00', hora_fin: '18:30' });
    await s.reloj(`${LUNES}T17:40:00`);
    await s.e.ok('post', `tutor/citas/${cita.id_cita}/nadie-vino`, { version: 1 }, { usuario: s.ana, clave: clave() });
    const nadie = await s.declaracion(cita.id_cita);
    expect(nadie).toMatchObject({ origen: 'FALTA', alumnos: [{ precio: '52.50', debe: '52.50' }] });
    for (const una of [todos, nadie]) expect((await s.confirmar(una)).status).toBe(200);
    expect(await s.leer('deudas')).toMatchObject({ totales: { saldo: '105.00' } });
    const previa = await s.contaOk('liquidaciones/previa', { id_tutor: s.tutorAna, desde: LUNES, hasta: LUNES });
    expect(previa).toMatchObject({ subtotal: '67.50', clases_sin_confirmar: 0 });
    expect(previa.clases.map(({ concepto, importe }: never) => [concepto, importe])).toEqual([
      ['FALTA', '33.75'],
      ['FALTA', '33.75'],
    ]);
    // La vista de siempre dice lo mismo: suma los cargos y no mira la tarifa de hoy.
    await s.e.sql(`UPDATE persona.persona_tutor SET pago_por_hora = 99 WHERE id_tutor = $1`, [s.tutorAna]);
    const vista = await s.e.sql(
      `SELECT concepto, importe::text, tarifa_hora_actual::text AS tarifa, confirmada FROM contabilidad.v_pendientes_pago_tutor WHERE id_tutor = $1`,
      [s.tutorAna],
    );
    expect(vista).toEqual(
      [1, 2].map(() => ({ concepto: 'FALTA', importe: '33.75', tarifa: '45.00', confirmada: true })),
    );
  });

  it('la cancelación tardía se observa y se corrige aunque la clase siga cancelada; deshecha, se retira', async () => {
    const cancelar = async (hora: string) => {
      await s.reloj(`${LUNES}T08:00:00`);
      const cita = await s.crear({ hora_inicio: `${hora}:00`, hora_fin: `${Number(hora) + 1}:00` });
      const { operacion } = await s.e.ok(
        'post',
        `tutor/citas/${cita.id_cita}/cancelar`,
        { version: 1, motivo: 'AVISO_ALUMNO' },
        { usuario: s.ana, clave: clave() },
      );
      return { cita, operacion };
    };
    const { cita } = await cancelar('10');
    const declarada = await s.declaracion(cita.id_cita);
    expect(declarada).toMatchObject({ origen: 'CANCELACION_TARDIA', alumnos: [{ debe: '35.00' }] });
    await s.contaOk(`declaraciones/${declarada.id}/observar`, {
      version_fila: declarada.version_fila,
      motivo: 'Ya pagó',
    });
    const vista = await s.e.ok('get', `tutor/citas/${cita.id_cita}`, undefined, { usuario: s.ana });
    expect(vista).toMatchObject({ estado: 'CANCELADA', acciones: ['CORREGIR'] });
    // No hubo clase, así que no hay hora de inicio: abrir el cierre no debe depender de ella.
    const abierto = await s.e.ok('post', `tutor/citas/${cita.id_cita}/cierre`, {}, { usuario: s.ana, clave: clave() });
    expect(abierto).toMatchObject({ hora_inicio_real: null, alumnos: [{ id: s.alumnos[0], debe: '35.00' }] });
    const corregida = await s.e.ok(
      'post',
      `tutor/citas/${cita.id_cita}/corregir`,
      { version: vista.version, alumnos: [{ id: s.alumnos[0], falta: true, efectivo: '35.00' }] },
      { usuario: s.ana, clave: clave() },
    );
    expect(corregida.estado).toBe('CANCELADA');
    expect((await s.confirmar(await s.declaracion(cita.id_cita))).status).toBe(200);

    const otra = await cancelar('12');
    const { numero } = await s.declaracion(otra.cita.id_cita);
    await s.e.ok('post', `tutor/operaciones/${otra.operacion.id}/deshacer`, undefined, { usuario: s.ana });
    const [retirada] = await s.e.sql(`SELECT estado FROM contabilidad.declaracion_cobro WHERE numero = $1`, [numero]);
    expect(retirada.estado).toBe('RETIRADA');
  });
});

describe('Pago a tutores', () => {
  const periodo = () => ({ id_tutor: s.tutorAna, desde: LUNES, hasta: LUNES });
  const preparar = (datos = {}) => s.conta('liquidaciones', { ...periodo(), ...datos });

  it.each([
    // 45 por hora sobre los segundos reales: no se redondea el tiempo, solo el importe.
    ['19:59:00', '44.25', 3540],
    ['20:01:00', '45.75', 3660],
    ['19:59:59', '44.99', 3599],
  ])('iniciada a las 19:00 y cerrada a las %s paga Bs %s', async (finReal, importe, segundos) => {
    await confirmada([{ id: s.alumnos[0], efectivo: '70.00' }], { inicio: '19:00', fin: '20:00', finReal });
    const { body } = await preparar();

    expect(body.data.clases).toMatchObject([{ segundos, importe, tarifa_hora: '45.00' }]);
    expect(body.data.total).toBe(importe);
  });

  it('sin pago propio cobra el general de la fecha de la clase; cero a propósito es cero', async () => {
    await s.e.sql(`UPDATE persona.persona_tutor SET pago_por_hora = NULL WHERE id_tutor = $1`, [s.tutorAna]);
    await s.e.sql(
      `INSERT INTO servicios_educativos.pago_tutor_general (pago_hora, vigente_desde) VALUES (30, '2027-02-01'), (99, '2027-03-02')`,
    );
    await confirmada([{ id: s.alumnos[0], efectivo: '70.00' }], { inicio: '19:00', fin: '20:00' });
    // Una clase sin cita no congeló nada: también vale la regla de su fecha, no la de hoy.
    await s.e.sql(
      `INSERT INTO servicios_educativos.clase_por_hora
         (id_aula, id_estudiante, id_tutor, id_materia_tree, motivo, hora_llegada, hora_salida, estado_operativo)
       VALUES ($1, $2, $3, $4, 'APOYO', '2027-01-04T10:00', '2027-01-04T11:00', 'CERRADA')`,
      [s.aula, s.alumnos[1], s.tutorAna, s.materia],
    );
    const datos = { ...periodo(), desde: '2027-01-01', incluir_sin_calendario: true };
    const tarifas = async () =>
      (await s.contaOk('liquidaciones/previa', datos)).clases.map((clase: Fila) => clase.tarifa_hora).sort();
    expect(await tarifas()).toEqual(['25.00', '30.00']);
    await s.e.sql(`UPDATE persona.persona_tutor SET pago_por_hora = 0 WHERE id_tutor = $1`, [s.tutorAna]);
    expect(await tarifas()).toEqual(['0.00', '30.00']);
  });

  it('solo entra lo confirmado; se aprueba, se paga con descuento de faltantes y nada se paga dos veces', async () => {
    const [a, b] = s.alumnos;
    const pagada = await s.dictar([{ id: a, efectivo: '105.00' }]);
    await s.confirmar(pagada, { efectivo_recibido: '95.00' });
    await s.dictar([{ id: b, efectivo: '105.00' }], { inicio: '17:00', fin: '18:30' });
    expect(await s.contaOk('liquidaciones/previa', periodo())).toMatchObject({
      ...{ subtotal: '67.50', clases_sin_confirmar: 1, faltantes_pendientes: '10.00' },
    });
    // La tarifa quedó congelada al agendar.
    await s.e.sql(`UPDATE persona.persona_tutor SET pago_por_hora = 99 WHERE id_tutor = $1`, [s.tutorAna]);
    expect(error(await preparar({ ajuste: '-7.50' }))).toEqual([400, 'DATO_OBLIGATORIO']);
    const borrador = (await preparar({ ajuste: '2.50', motivo_ajuste: 'Pasajes' })).body.data;
    expect(borrador).toMatchObject({ numero: 'LQ-2027-0001', subtotal: '67.50', total: '70.00', estado: 'BORRADOR' });
    expect(error(await preparar())).toEqual([409, 'SIN_CLASES_POR_PAGAR']);
    const suyos = () => s.e.ok('get', 'tutor/pagos', undefined, { usuario: s.ana });
    expect(await suyos()).toEqual([]);

    const aprobada = await s.contaOk(`liquidaciones/${borrador.id}/aprobar`, { version_fila: borrador.version_fila });
    expect([await s.saldo('5.1.001'), await s.saldo(`2.1.03.T${s.tutorAna}`)]).toEqual(['70.00', '70.00']);
    expect(await suyos()).toHaveLength(1);
    // Una clase liquidada no se puede desconfirmar.
    expect(error(await s.conta(`declaraciones/${pagada.id}/devolver`, { motivo: 'Error' }))).toEqual([
      ...[409, 'CLASE_EN_PLANILLA'],
    ]);
    const pagar = (cuerpo: object) =>
      s.conta(`liquidaciones/${borrador.id}/pagar`, {
        version_fila: aprobada.version_fila,
        medio: 'EFECTIVO',
        ...cuerpo,
      });
    expect(error(await pagar({}))).toEqual([400, 'DATO_OBLIGATORIO']);
    expect(error(await pagar({ descuento_faltantes: '10.01' }))).toEqual([422, 'REGLA_NO_CUMPLIDA']);
    const intentos = await Promise.all([1, 2, 3].map(() => pagar({ descuento_faltantes: '10.00' })));
    expect(intentos.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
    expect([await s.saldo(`2.1.03.T${s.tutorAna}`), await s.saldo(`1.1.02.02.T${s.tutorAna}`)]).toEqual([
      '0.00',
      '0.00',
    ]);
    expect(await s.saldo('1.1.01.001')).toBe('35.00');
    const [{ id_pago_tutor }] = (await suyos()) as never as Array<{ id_pago_tutor: string }>;
    expect(await s.e.ok('get', `tutor/pagos/${id_pago_tutor}`, undefined, { usuario: s.ana })).toMatchObject({
      ...{ estado: 'PAGADO', clases: [{ concepto: 'CLASE', segundos: 5400 }] },
    });
    expect((await s.e.llamar('get', `tutor/pagos/${id_pago_tutor}`, undefined, { usuario: s.beto })).status).toBe(404);

    // Se deshace paso a paso, y la clase vuelve a estar por pagar.
    const anular = () => s.contaOk(`liquidaciones/${borrador.id}/anular`, { motivo: 'Mal calculada' });
    expect(await anular()).toMatchObject({ estado: 'APROBADO', descuento_faltantes: '0.00' });
    expect(await s.saldo(`1.1.02.02.T${s.tutorAna}`)).toBe('10.00');
    expect(await anular()).toMatchObject({ estado: 'ANULADO' });
    await s.cuadra();
    expect((await preparar()).body.data).toMatchObject({ numero: 'LQ-2027-0002', total: '67.50' });
  });

  it('la misma persona prepara, aprueba y paga, y queda escrito; la suya no la toca en ningún paso', async () => {
    await confirmada([{ id: s.alumnos[0], efectivo: '105.00' }]);
    await s.e.sql(
      `INSERT INTO seguridad.usuario_rol (id_persona, id_rol) SELECT $1, id_rol FROM seguridad.rol WHERE codigo = 'CONTADOR'`,
      [s.ana],
    );
    const comoAna = (ruta: string, cuerpo: Fila) => s.conta(ruta, cuerpo, s.ana);
    const propia = [403, 'SEPARACION_DE_FUNCIONES'];
    expect(error(await comoAna('liquidaciones', periodo()))).toEqual(propia);
    const { id, version_fila } = (await preparar()).body.data;
    expect(error(await comoAna(`liquidaciones/${id}/aprobar`, { version_fila }))).toEqual(propia);
    const aprobada = await s.contaOk(`liquidaciones/${id}/aprobar`, { version_fila });
    const pago = { version_fila: aprobada.version_fila, medio: 'EFECTIVO', descuento_faltantes: '0' };
    expect(error(await comoAna(`liquidaciones/${id}/pagar`, pago))).toEqual(propia);
    const pagada = await s.contaOk(`liquidaciones/${id}/pagar`, pago);
    expect(pagada).toMatchObject({ estado: 'PAGADO' });
    expect(
      await s.e.sql(
        `SELECT id_usuario_aprobacion::int AS aprueba, id_usuario_pago::int AS paga FROM contabilidad.pago_tutor WHERE id_pago_tutor = $1`,
        [id],
      ),
    ).toEqual([{ aprueba: s.contador, paga: s.contador }]);
  });

  it('el descuento de faltantes no lleva una fecha anterior al faltante que cubre', async () => {
    const [a, b] = s.alumnos;
    const corta = async (id: string, falta: number, fecha: string) =>
      s.confirmar(await s.dictar([{ id, efectivo: '105.00' }], { fecha }), {
        efectivo_recibido: (105 - falta).toFixed(2),
      });
    await corta(a, 10, LUNES);
    const { id, version_fila } = (await preparar()).body.data;
    const aprobada = await s.contaOk(`liquidaciones/${id}/aprobar`, { version_fila, fecha: LUNES });
    await corta(b, 5, '2027-03-04');
    const pagar = (fecha: string, descuento_faltantes: string) =>
      s.conta(`liquidaciones/${id}/pagar`, {
        ...{ version_fila: aprobada.version_fila, medio: 'EFECTIVO', fecha, descuento_faltantes },
      });
    // Los Bs 10 más antiguos son del lunes; el centavo que sigue, del jueves.
    const mal = await pagar('2027-03-02', '10.01');
    expect([...error(mal), mal.body.error.field]).toEqual([422, 'FECHA_INVALIDA', 'fecha']);
    expect((await pagar('2027-03-02', '10.00')).status).toBe(200);
    await s.contaOk(`liquidaciones/${id}/anular`, { motivo: 'Otra fecha', fecha: '2027-03-04' });
    const otra = await s.leer(`liquidaciones/${id}`);
    const cuerpo = {
      version_fila: otra.version_fila,
      medio: 'EFECTIVO',
      fecha: '2027-03-04',
      descuento_faltantes: '15.00',
    };
    expect((await s.conta(`liquidaciones/${id}/pagar`, cuerpo)).status).toBe(200);
  });

  it('paga hasta la primera vez que se tocó terminar; si se corrige, el contador ve la hora anotada y el motivo', async () => {
    const dictar = async (inicio: string, tocar: string, cerrarA: string, datos = {}) => {
      await s.reloj(`${LUNES}T${inicio}:00`);
      const cita = await s.crear({ hora_inicio: inicio, hora_fin: `${Number(inicio.slice(0, 2)) + 1}:00` });
      const sesion = () => ({ usuario: s.ana, clave: clave() });
      await s.e.ok('post', `tutor/citas/${cita.id_cita}/iniciar`, { version: 1 }, sesion());
      await s.reloj(`${LUNES}T${tocar}`);
      await s.e.ok('post', `tutor/citas/${cita.id_cita}/cierre`, {}, sesion());
      await s.reloj(`${LUNES}T${cerrarA}`);
      const alumnos = [{ id: s.alumnos[0], falta: false, debe: '70.00' }];
      await s.e.ok('post', `tutor/citas/${cita.id_cita}/cerrar`, { version: 2, alumnos, ...datos }, sesion());
      return s.declaracion(cita.id_cita);
    };
    const normal = await dictar('10:00', '11:00:30', '11:20:00');
    expect(normal).toMatchObject({ hora_fin_real: '11:00:30', correccion_fin: null });
    const correccion_fin = { hora_anotada: `${LUNES}T12:40:00`, motivo: 'Toqué antes de tiempo' };
    const corregida = await dictar('12:00', '12:40:00', '13:05:00', {
      ...{ hora_fin_real: `${LUNES}T13:00:00`, motivo_correccion: correccion_fin.motivo },
    });
    expect(corregida).toMatchObject({ hora_inicio_real: '12:00:00', hora_fin_real: '13:00:00', correccion_fin });
    for (const una of [normal, corregida]) await s.confirmar(una);
    const { data } = (await preparar()).body;
    // 3630 s a Bs 45 la hora son 45,375.
    expect(data.clases).toMatchObject([
      { segundos: 3630, importe: '45.38', correccion_fin: null },
      { segundos: 3600, importe: '45.00', correccion_fin },
    ]);
  });

  it('con el mes cerrado, el devengo espera otra fecha y no deja nada a medias', async () => {
    await confirmada([{ id: s.alumnos[0], efectivo: '105.00' }]);
    await cerrarMes(s, '2027-03-01');
    await s.reloj('2027-04-05T09:00:00');
    const { id, version_fila } = (await preparar()).body.data;
    const aprobar = (cuerpo = {}) => s.conta(`liquidaciones/${id}/aprobar`, { version_fila, ...cuerpo });
    expect(error(await aprobar())).toEqual([409, 'PERIODO_CERRADO']);
    expect(await s.leer(`liquidaciones/${id}`)).toMatchObject({ estado: 'BORRADOR', version_fila });
    expect((await aprobar({ fecha: '2027-04-05' })).body.data).toMatchObject({ estado: 'APROBADO' });
  });

  it('dos personas preparan a la vez: una sola liquidación', async () => {
    await confirmada([{ id: s.alumnos[0], efectivo: '105.00' }]);
    const intentos = await Promise.all([1, 2, 3, 4].map(() => preparar()));
    expect(intentos.map(({ status }) => status).sort()).toEqual([201, 409, 409, 409]);
  });

  it('el pago a tutores ya no se escribe desde la pantalla genérica', async () => {
    const { status, body } = await s.e.llamar(
      'post',
      'contabilidad/pago-tutor',
      { id_tutor: s.tutorAna, periodo_inicio: LUNES, subtotal: 10, total: 10 },
      { usuario: s.contador },
    );
    expect([status, body.error?.code]).toEqual([409, 'DOCUMENTO_CONTABILIZADO']);
  });
});
