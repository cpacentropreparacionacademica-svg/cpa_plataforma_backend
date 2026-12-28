import type { Fila } from '../etapa1/entorno';
import { clave, LUNES } from '../etapa3/agenda';
import { Cobros, crearCobros, error } from './cobros';

jest.setTimeout(240000);

let s: Cobros;
let a: string;
let b: string;
beforeEach(async () => {
  s = await crearCobros('pagar_de_mas');
  [a, b] = s.alumnos;
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});
const cuenta = (id = a) => s.leer(`deudas/${id}`);
const aFavor = (id: string) => s.saldo(`2.1.07.E${id}`);
const TARDE = { inicio: '17:00', fin: '18:30' };
const rechazo = (respuesta: Fila) => [...error(respuesta as never), respuesta.body.error.sobran];

/** Contabilidad la observa y el tutor la corrige: lo que iba con saldo a favor queda debiendo. */
const sinSaldo = async (id: string) => {
  const { version_fila, id_cita, alumnos } = await s.leer(`declaraciones/${id}`);
  await s.contaOk(`declaraciones/${id}/observar`, { motivo: 'Sin ese saldo', version_fila });
  const [{ version }] = await s.e.sql(
    `SELECT version_registro AS version FROM servicios_educativos.cita WHERE id_cita = $1`,
    [id_cita],
  );
  const lineas = alumnos.map(({ id: alumno, falta, efectivo, saldo_a_favor }: Fila) => ({
    ...{ id: alumno, falta, efectivo, debe: saldo_a_favor },
  }));
  const cuerpo = { version, alumnos: lineas };
  await s.e.ok('post', `tutor/citas/${id_cita}/corregir`, cuerpo, { usuario: s.ana, clave: clave() });
};

describe('Al cerrar la clase', () => {
  it('sin confirmarlo, o con otro importe, se rechaza y dice cuánto sobra', async () => {
    const cerrar = async (alumno: Fila, opciones: Fila) =>
      s.dictar([{ id: a, ...alumno }], { ...opciones, soloCerrar: (accion) => accion() });
    const primero = await cerrar({ efectivo: '125.00' }, {});
    expect(rechazo(primero)).toEqual([422, 'DECLARACION_NO_CUADRA', '20.00']);
    expect(primero.body.error).toMatchObject({ field: 'alumnos', index: 0 });
    // La clase de Ana sigue abierta: la otra la da Beto.
    const segundo = await cerrar(
      { efectivo: '125.00', queda_a_favor: '19.99' },
      { ...TARDE, tutor: 'beto', aula: s.aula2 },
    );
    expect(rechazo(segundo)).toEqual([422, 'DECLARACION_NO_CUADRA', '20.00']);
    expect(segundo.body.error).toMatchObject({ field: 'queda_a_favor', index: 0 });
  });

  it('no se puede quedar debiendo ni usar saldo en el mismo cobro', async () => {
    const pago = { id: a, efectivo: '120.00', debe: '5.00', queda_a_favor: '20.00' };
    const respuesta = await s.dictar([pago], { soloCerrar: (cerrar) => cerrar() });
    expect(rechazo(respuesta)).toEqual([422, 'DECLARACION_NO_CUADRA', '20.00']);
  });

  it('dice de quién es, nace al confirmar como pasivo y no como ingreso, y se usa después', async () => {
    const declarada = await s.dictar([
      { id: a, efectivo: '125.00', queda_a_favor: '20.00' },
      { id: b, qr: '110.50', referencia_qr: 'QR-MAS-1', queda_a_favor: '5.50' },
    ]);
    expect(declarada.alumnos).toMatchObject([{ queda_a_favor: '20.00' }, { queda_a_favor: '5.50' }]);
    const propuestas = declarada.asiento_propuesto.lineas.filter(({ cuenta: { codigo } }: Fila) =>
      codigo.startsWith('2.1.07'),
    );
    expect(propuestas.map(({ haber }: Fila) => haber).sort()).toEqual(['20.00', '5.50']);
    // Todavía no existe: ni se ve ni se puede gastar.
    expect(await cuenta()).toMatchObject({ saldo: '0.00', saldo_a_favor: { total: '0.00' }, saldo_a_favor_origen: [] });
    expect((await s.confirmar(declarada)).status).toBe(200);

    expect([await aFavor(a), await aFavor(b)]).toEqual(['20.00', '5.50']);
    expect(await s.saldo('4.1.01.001')).toBe('210.00');
    expect(await cuenta()).toMatchObject({
      ...{ saldo: '-20.00', saldo_a_favor: { total: '20.00', reservado: '0.00', disponible: '20.00' } },
      saldo_a_favor_origen: [
        { fecha: LUNES, documento: declarada.numero, importe: '20.00', usado: '0.00', queda: '20.00' },
      ],
    });
    expect((await s.leer('deudas')).alumnos.map(({ a_favor }: Fila) => a_favor).sort()).toEqual(['20.00', '5.50']);

    const usada = await s.dictar([{ id: a, efectivo: '90.00', saldo_a_favor: '15.00' }], TARDE);
    expect((await s.confirmar(usada)).status).toBe(200);
    expect(await aFavor(a)).toBe('5.00');
    expect((await cuenta()).saldo_a_favor_origen).toMatchObject([{ usado: '15.00', queda: '5.00' }]);
    // Ya se usó: primero hay que deshacer ese uso.
    const devolver = (id: string) => s.conta(`declaraciones/${id}/devolver`, { motivo: 'Mal cobrado' });
    expect(error(await devolver(declarada.id))).toEqual([409, 'DOCUMENTO_CON_COBROS']);
    expect((await devolver(usada.id)).status).toBe(200);
    // Devuelta, la clase sigue contando con ese dinero hasta que se corrija.
    expect(error(await devolver(declarada.id))).toEqual([409, 'SALDO_YA_DECLARADO']);
    await sinSaldo(usada.id);
    expect((await devolver(declarada.id)).status).toBe(200);
    expect([await aFavor(a), await aFavor(b)]).toEqual(['0.00', '0.00']);
  });

  it('dos clases del mismo alumno a la vez abren una sola cuenta', async () => {
    const uno = await s.dictar([{ id: a, efectivo: '106.00', queda_a_favor: '1.00' }]);
    const dos = await s.dictar([{ id: a, efectivo: '107.00', queda_a_favor: '2.00' }], TARDE);
    const respuestas = await Promise.all([s.confirmar(uno), s.confirmar(dos, {}, s.contador2)]);
    expect(respuestas.map(({ status }) => status)).toEqual([200, 200]);
    expect(await aFavor(a)).toBe('3.00');
  });

  it('si se rechaza la rebaja, sale primero de lo que pagó de más', async () => {
    const declarada = await s.dictar([
      { id: a, total_acordado: '50.00', motivo_rebaja: 'PROMOCION', efectivo: '80.00', queda_a_favor: '30.00' },
    ]);
    expect(Number(declarada.alumnos[0].por_autorizar)).toBeGreaterThan(0);
    const [{ version }] = await s.e.sql(
      `SELECT version_registro AS version FROM servicios_educativos.cita WHERE id_cita = $1`,
      [declarada.id_cita],
    );
    const decision = { version, id_estudiante: a, aprobar: false, motivo: 'No corresponde' };
    const sesion = { usuario: s.administracion, clave: clave() };
    await s.e.ok('post', `agenda/citas/${declarada.id_cita}/rebajas/resolver`, decision, sesion);
    const nueva = await s.declaracion(declarada.id_cita);
    // Rebaja de 55 con límite de 21: los otros 34 se cubren con los 30 que sobraban y quedan 4 por cobrar.
    expect(nueva.alumnos[0]).toMatchObject({ queda_a_favor: '0.00', debe: '4.00', descuento: '21.00' });
    expect((await s.confirmar(nueva)).status).toBe(200);
  });
});

describe('Al cobrar una deuda', () => {
  const conDeuda = async () => s.confirmar(await s.dictar([{ id: a, debe: '105.00' }]));
  const cobrar = (datos: Fila, llave = clave()) =>
    s.e.llamar('post', `contabilidad/deudas/${a}/cobros`, datos, { usuario: s.contador, clave: llave });

  it('cancela la deuda y deja lo demás a favor, con efectivo o QR, una sola vez', async () => {
    await conDeuda();
    expect(rechazo(await cobrar({ efectivo: '125.00' }))).toEqual([422, 'PAGO_MAYOR_A_LA_DEUDA', '20.00']);
    expect(rechazo(await cobrar({ efectivo: '125.00', queda_a_favor: '10.00' }))).toEqual([
      ...[422, 'PAGO_MAYOR_A_LA_DEUDA', '20.00'],
    ]);
    // Pagar una parte y dejar algo a favor se contradice.
    expect(error(await cobrar({ efectivo: '50.00', queda_a_favor: '10.00' }))).toEqual([422, 'PAGO_MAYOR_A_LA_DEUDA']);
    const pago = { efectivo: '100.00', qr: '25.00', referencia_qr: 'QR-MAS-2', queda_a_favor: '20.00' };
    const llave = clave();
    const respuestas = await Promise.all([1, 2, 3].map(() => cobrar(pago, llave)));
    expect(new Set(respuestas.map(({ body }) => body.data?.id)).size).toBe(1);
    const recibo = respuestas[0].body.data;
    expect(recibo).toMatchObject({ queda_a_favor: '20.00', aplicado: [{ importe: '105.00', saldo: '0.00' }] });
    expect(await cuenta()).toMatchObject({ saldo: '-20.00', pendientes: [], saldo_a_favor: { disponible: '20.00' } });
    expect((await cuenta()).saldo_a_favor_origen).toMatchObject([{ documento: recibo.numero, queda: '20.00' }]);
    expect((await s.leer('cobranza?desde=2027-03-01&hasta=2027-03-31')).saldo_a_favor_de_alumnos).toBe('20.00');

    const usada = await s.dictar([{ id: a, efectivo: '85.00', saldo_a_favor: '20.00' }], TARDE);
    await s.confirmar(usada);
    const anular = () => s.conta(`recibos/${recibo.id}/anular`, { motivo: 'Billete falso' });
    expect(error(await anular())).toEqual([409, 'DOCUMENTO_CON_COBROS']);
    await s.contaOk(`declaraciones/${usada.id}/devolver`, { motivo: 'Revisar' });
    expect(error(await anular())).toEqual([409, 'SALDO_YA_DECLARADO']);
    await sinSaldo(usada.id);
    expect((await anular()).status).toBe(200);
    expect(await aFavor(a)).toBe('0.00');
    expect((await cuenta()).pendientes).toMatchObject([{ saldo: '105.00' }]);
  });

  it('dos cobros a la vez no dejan el saldo dos veces; el tutor no tiene saldo a favor', async () => {
    await conDeuda();
    const pago = { efectivo: '125.00', queda_a_favor: '20.00', es_otra: true };
    const respuestas = await Promise.all([cobrar(pago), cobrar(pago)]);
    expect(respuestas.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(await aFavor(a)).toBe('20.00');
    const tutor = await s.conta(`rendicion/${s.tutorAna}/cobros`, { efectivo: '5.00', queda_a_favor: '5.00' });
    expect(tutor.status).toBeGreaterThanOrEqual(400);
  });
});

describe('Al vender un paquete', () => {
  it('nace al confirmar; la caja recibe todo, y anular lo revierte si no se usó', async () => {
    const vender = (datos: Fila) =>
      s.conta('paquetes', { id_estudiante: a, minutos: 600, precio: '500.00', ...datos }, s.contador2);
    expect(rechazo(await vender({ efectivo: '520.00' }))).toEqual([422, 'PAGO_NO_CUADRA', '20.00']);
    const falta = await vender({ efectivo: '480.00' });
    expect(falta.body.error).toMatchObject({ code: 'PAGO_NO_CUADRA', faltan: '20.00' });
    expect(error(await vender({ efectivo: '480.00', debe: '40.00', queda_a_favor: '20.00' }))).toEqual([
      ...[422, 'PAGO_NO_CUADRA'],
    ]);
    const pago = { efectivo: '500.00', qr: '20.00', referencia_qr: 'QR-MAS-3', queda_a_favor: '20.00' };
    const vendido = await s.soloVender(a, pago);
    expect(vendido).toMatchObject({ precio: '500.00', queda_a_favor: '20.00' });
    expect((await cuenta()).saldo_a_favor.total).toBe('0.00');
    const vigente = (await s.confirmarPaquete(vendido)).body.data;
    expect([await aFavor(a), await s.saldo(`2.1.06.E${a}`)]).toEqual(['20.00', '500.00']);
    expect((await cuenta()).saldo_a_favor_origen).toMatchObject([{ documento: vigente.numero, queda: '20.00' }]);
    const devolucion = await s.contaOk(`deudas/${a}/devoluciones`, {
      importe: '20.00',
      motivo: 'Lo pidió',
      fuera_de_caja: 'Lo entregó dirección',
    });
    const anular = () => s.conta(`paquetes/${vigente.id}/anular`, { motivo: 'Se arrepintió' });
    expect(error(await anular())).toEqual([409, 'DOCUMENTO_CON_COBROS']);
    await s.contaOk(`devoluciones/${devolucion.id}/anular`, { motivo: 'No se entregó' });
    expect((await anular()).status).toBe(200);
    expect([await aFavor(a), await s.saldo(`2.1.06.E${a}`)]).toEqual(['0.00', '0.00']);
  });

  it('observado, se corrige con otro pago y lo que sobraba deja de quedar a favor', async () => {
    const vendido = await s.soloVender(a, { efectivo: '520.00', queda_a_favor: '20.00' });
    const observado = await s.contaOk(`paquetes/${vendido.id}/observar`, {
      ...{ version_fila: vendido.version_fila, motivo: 'Eran 500' },
    });
    const pago = { version_fila: observado.version_fila, efectivo: '500.00' };
    const corregido = await s.contaOk(`paquetes/${vendido.id}/corregir`, pago, s.contador2);
    expect(corregido).toMatchObject({ efectivo: '500.00', queda_a_favor: '0.00' });
    expect((await s.confirmarPaquete(corregido)).status).toBe(200);
    expect(await aFavor(a)).toBe('0.00');
  });
});
