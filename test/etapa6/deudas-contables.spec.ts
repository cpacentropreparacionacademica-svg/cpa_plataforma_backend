import { randomUUID } from 'crypto';
import { unico } from '../etapa1/datos';
import { descuadres } from '../etapa1/cuadre';
import { Fila } from '../etapa1/entorno';
import { abrirCentro, Centro, CUENTA, HOY } from './centro';

jest.setTimeout(240000);
let c: Centro;
beforeAll(async () => {
  c = await abrirCentro('deudas_contables');
});
afterAll(() => c?.e.cerrar());
afterEach(async () => expect(await descuadres(c.e)).toEqual({}));

const base = { monto: '1000', plazo_meses: 10 };
const prestamo = async (cambios: Fila = {}) =>
  c.hecho('deuda', { ...base, id_proveedor: await c.proveedor(), motivo: 'PRESTAMO', medio: 'BANCO', ...cambios });
const cuota = (id: string, cambios: Fila = {}) =>
  c.hecho(`deuda/${id}/cuota`, { capital: '100', medio: 'BANCO', ...cambios });
const enLista = async (id: string) => (await c.leer('deudas')).body.data.find((deuda: Fila) => deuda.id_deuda === id);

describe('Alta de la deuda', () => {
  it('un préstamo entra al banco o a la caja y queda como deuda', async () => {
    const banco = await prestamo();
    expect(banco.numero).toMatch(/^DE-\d{4}-\d{4}$/);
    expect(await c.netos(banco.id_transaccion)).toEqual({ [CUENTA.BANCO]: 1000, [CUENTA.PRESTAMO]: -1000 });
    const efectivo = await prestamo({ medio: 'EFECTIVO' });
    expect(await c.netos(efectivo.id_transaccion)).toEqual({ [CUENTA.EFECTIVO]: 1000, [CUENTA.PRESTAMO]: -1000 });
  });

  it('una compra a crédito va a su gasto o equipo y se debe al proveedor', async () => {
    const id_proveedor = await c.proveedor();
    const deuda = await c.hecho('deuda', {
      ...base,
      id_proveedor,
      motivo: 'COMPRA_CREDITO',
      clasificacion: 'ACTIVO_COMPRA_COMPUTO',
    });
    expect(await c.netos(deuda.id_transaccion)).toEqual({ '1.2.01.010': 1000, [CUENTA.PROVEEDORES]: -1000 });
    const { data } = (await c.leer('por-pagar')).body;
    expect(data.proveedores).toContainEqual(
      expect.objectContaining({ id_proveedor, por_deudas: 1000, por_compras: 0 }),
    );
    expect(data.sin_detalle).toBe(455);
  });

  it('lo que está en la apertura no se contabiliza otra vez ni supera lo que hay en ella', async () => {
    const antes = await c.saldo(CUENTA.PRESTAMO);
    const datos = async (monto: string, tipo = 'PRESTAMO') => ({
      ...base,
      monto,
      id_proveedor: await c.proveedor(),
      motivo: 'SALDO_APERTURA',
      tipo,
    });
    expect(await c.fallo('deuda', await datos('41125.49'))).toEqual([422, 'NO_ESTA_EN_APERTURA', 'monto']);
    const deuda = await c.hecho('deuda', await datos('41125.48'));
    expect(deuda.id_transaccion).toBeNull();
    expect(await c.saldo(CUENTA.PRESTAMO)).toBe(antes);
    expect(await c.fallo('deuda', await datos('0.01'))).toEqual([422, 'NO_ESTA_EN_APERTURA', 'monto']);
    // Su cuota sí se contabiliza, y anulada la deuda vuelve a poder detallarse.
    const pagada = await cuota(deuda.id_deuda);
    expect((await c.anular('DEUDA', deuda.id_deuda)).body.error.code).toBe('DEUDA_CON_CUOTAS');
    await c.anular('CUOTA', pagada.id_pago);
    expect((await c.anular('DEUDA', deuda.id_deuda)).status).toBe(201);
    await c.hecho('deuda', await datos('455', 'PROVEEDOR'));
    expect((await c.leer('por-pagar')).body.data.sin_detalle).toBe(0);
    const [{ id_deuda }] = await c.e.sql(`SELECT id_deuda FROM deuda.deuda WHERE monto_inicial = 455`);
    await c.anular('DEUDA', id_deuda);
  });

  it('avisa si la deuda ya está como compra por pagar', async () => {
    const id_proveedor = await c.proveedor();
    await c.comprar({ id_bien: await c.producto(), id_proveedor, efectivo: undefined, por_pagar: '50' });
    const deuda = { ...base, id_proveedor, motivo: 'COMPRA_CREDITO', clasificacion: 'GASTO_COMPRA_VARIOS' };
    expect(await c.fallo('deuda', deuda)).toEqual([409, 'POSIBLE_DUPLICADO', 'es_otra_deuda']);
    await c.hecho('deuda', { ...deuda, es_otra_deuda: true });
  });

  it('sin motivo, de un día futuro o de antes de la apertura no se registra', async () => {
    const id_proveedor = await c.proveedor();
    const pedir = (cambios: Fila) =>
      c.fallo('deuda', { ...base, id_proveedor, motivo: 'PRESTAMO', medio: 'BANCO', ...cambios });
    expect(await pedir({ motivo: undefined })).toEqual([400, 'DATO_OBLIGATORIO', 'motivo']);
    expect(await pedir({ medio: undefined })).toEqual([400, 'DATO_OBLIGATORIO', 'medio']);
    expect(await pedir({ fecha_inicio: '2099-01-01' })).toEqual([422, 'FECHA_INVALIDA', 'fecha_inicio']);
    expect(await pedir({ fecha_inicio: '2026-01-01' })).toEqual([422, 'ANTES_DE_APERTURA', 'fecha_inicio']);
  });
});

describe('Cuotas', () => {
  it('separan capital, interés y cargos, y bajan solo el capital', async () => {
    const { id_deuda } = await prestamo();
    const pago = await cuota(id_deuda, { capital: '95.58', interes: '10', seguro: '1.50', otros: '0.50' });
    expect(pago).toMatchObject({ total: 107.58, saldo: 904.42 });
    expect(await c.netos(pago.id_transaccion)).toEqual({
      [CUENTA.AMORTIZACION]: 95.58,
      [CUENTA.INTERESES]: 10,
      [CUENTA.VARIOS]: 2,
      [CUENTA.BANCO]: -107.58,
    });
    expect(await enLista(id_deuda)).toMatchObject({ saldo: 904.42, cuotas_pagadas: 1 });
    expect((await c.anular('CUOTA', pago.id_pago)).status).toBe(201);
    expect(await enLista(id_deuda)).toMatchObject({ saldo: 1000, cuotas_pagadas: 0 });
  });

  it('no pagan más que el saldo, ni con dos a la vez, ni escribiendo en la base', async () => {
    const { id_deuda } = await prestamo();
    const a = () => c.enviar(`deuda/${id_deuda}/cuota`, { capital: '600', medio: 'BANCO' });
    expect((await Promise.all([a(), a()])).map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(await c.fallo(`deuda/${id_deuda}/cuota`, { capital: '400.01', medio: 'BANCO' })).toEqual([
      409,
      'MAYOR_AL_SALDO',
      'capital',
    ]);
    await expect(
      c.e.sql('INSERT INTO deuda.pago (id_deuda, capital_amortizado) VALUES ($1, 1)', [id_deuda]),
    ).rejects.toMatchObject({ constraint: 'ck_cuota_con_asiento' });
    await expect(
      c.e.sql('UPDATE deuda.deuda SET monto_inicial = 9 WHERE id_deuda = $1', [id_deuda]),
    ).rejects.toMatchObject({ code: '55000' });
    await expect(
      c.e.sql('UPDATE deuda.pago SET capital_amortizado = 9 WHERE id_deuda = $1', [id_deuda]),
    ).rejects.toMatchObject({ code: '55000' });
  });

  it('cambiar la cuenta configurada no parte una deuda ya registrada', async () => {
    const { id_deuda } = await prestamo();
    await c.e.sql(
      `UPDATE contabilidad.configuracion_cuenta_operativa SET id_cuenta = (SELECT id_cuenta FROM contabilidad.cuenta WHERE codigo = $1)
        WHERE codigo = 'PASIVO_PRESTAMOS_AMORTIZACION'`,
      [CUENTA.PRESTAMO],
    );
    expect((await c.netos((await cuota(id_deuda)).id_transaccion))[CUENTA.AMORTIZACION]).toBe(100);
    const nueva = await prestamo();
    expect((await c.netos((await cuota(nueva.id_deuda)).id_transaccion))[CUENTA.PRESTAMO]).toBe(100);
    await expect(
      c.e.sql(
        `UPDATE contabilidad.configuracion_cuenta_operativa SET id_cuenta = (SELECT id_cuenta FROM contabilidad.cuenta WHERE codigo = '5.5.001')
          WHERE codigo = 'PASIVO_PRESTAMOS'`,
      ),
    ).rejects.toMatchObject({ constraint: 'ck_cuenta_operativa_tipo' });
  });

  it('un mes cerrado no las recibe y el doble envío paga una vez', async () => {
    const { id_deuda } = await prestamo({ fecha_inicio: '2026-07-01' });
    await c.cerrarMes(8);
    expect(
      (await c.fallo(`deuda/${id_deuda}/cuota`, { capital: '1', medio: 'BANCO', fecha_pago: '2026-08-05' }))[1],
    ).toBe('PERIODO_CERRADO');
    expect(
      await c.fallo(`deuda/${id_deuda}/cuota`, { capital: '1', medio: 'BANCO', fecha_pago: '2026-06-30' }),
    ).toEqual([422, 'FECHA_INVALIDA', 'fecha_pago']);
    const clave = randomUUID();
    await Promise.all(
      [1, 2, 3].map(() =>
        c.enviar(`deuda/${id_deuda}/cuota`, { capital: '100', medio: 'BANCO', fecha_pago: HOY }, 'CONTADOR', clave),
      ),
    );
    expect((await enLista(id_deuda)).saldo).toBe(900);
  });

  it('una cuota y anular la deuda a la vez: gana una', async () => {
    const { id_deuda } = await prestamo();
    const estados = await Promise.all([
      c.enviar(`deuda/${id_deuda}/cuota`, { capital: '100', medio: 'BANCO' }),
      c.anular('DEUDA', id_deuda),
    ]);
    expect(estados.map(({ status }) => status).sort()).toEqual([201, 409]);
  });
});

it('los nombres repetidos no confunden: cada documento encuentra el suyo', async () => {
  const { numero, id_deuda } = await prestamo({ detalle: unico('Préstamo') });
  const { data } = (await c.leer(`documentos?tipo=DEUDA&buscar=${numero}`)).body;
  expect(data).toEqual([expect.objectContaining({ id: id_deuda, numero, importe: 1000, estado: 'VIGENTE' })]);
});
