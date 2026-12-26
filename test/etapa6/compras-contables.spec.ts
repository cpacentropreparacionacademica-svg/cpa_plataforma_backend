import { randomUUID } from 'crypto';
import { descuadres } from '../etapa1/cuadre';
import { abrirCentro, Centro, CUENTA, HOY } from './centro';

jest.setTimeout(240000);
let c: Centro;
beforeAll(async () => {
  c = await abrirCentro('compras_contables');
});
afterAll(() => c?.e.cerrar());
/** Pase lo que pase en cada prueba, el inventario y el mayor siguen siendo lo mismo. */
afterEach(async () => {
  expect(await descuadres(c.e)).toEqual({});
  const { cuentas } = await c.cuadre();
  for (const cuenta of cuentas) expect(cuenta).toMatchObject({ diferencia: 0, sin_explicar: 0 });
});

describe('Comprar para vender', () => {
  it('entra a existencias por lo que costó y la venta saca ese mismo costo', async () => {
    const id_bien = await c.producto();
    const id_proveedor = await c.proveedor();
    const compra = await c.comprar({
      id_bien,
      id_proveedor,
      cantidad: 3,
      costo_total: '10',
      efectivo: '4',
      banco: '3.50',
      por_pagar: '2.50',
    });
    expect(compra).toMatchObject({
      numero: expect.stringMatching(/^CO-\d{4}-\d{4}$/),
      total: 10,
      por_pagar: 2.5,
      existencias: '3',
    });
    expect(await c.netos(compra.id_transaccion)).toEqual({
      [CUENTA.EXISTENCIAS]: 10,
      [CUENTA.EFECTIVO]: -4,
      [CUENTA.BANCO]: -3.5,
      [CUENTA.PROVEEDORES]: -2.5,
    });
    expect(await c.hay(id_bien)).toEqual([3, 10]);
    const venta = await c.vender(id_bien, 1);
    expect((await c.netos(venta))[CUENTA.EXISTENCIAS]).toBe(-3.33);
    await c.vender(id_bien, 2);
    expect(await c.hay(id_bien)).toEqual([0, 0]);
  });

  it('muchas unidades de poco valor no pierden centavos', async () => {
    const id_bien = await c.producto();
    await c.comprar({ id_bien, cantidad: 30000, costo_total: '1000', efectivo: '1000' });
    expect(await c.hay(id_bien)).toEqual([30000, 1000]);
    await c.vender(id_bien, 7);
  });

  it('un producto sin lotes y con cuenta propia usa la suya, igual que su venta', async () => {
    const [{ id_cuenta }] = await c.e
      .sql(`UPDATE contabilidad.cuenta SET estado_registro = 'Activo' WHERE codigo = '1.1.08.003' RETURNING id_cuenta`)
      .then((r) => (Array.isArray(r[0]) ? r[0] : r) as Array<{ id_cuenta: string }>);
    const id_bien = await c.producto({
      controla_inventario_loteable: false,
      controla_inventario_no_loteable: true,
      id_cuenta_existencias: id_cuenta,
    });
    const { id_transaccion } = await c.comprar({ id_bien });
    expect((await c.netos(id_transaccion))['1.1.08.003']).toBe(50);
    expect((await c.netos(await c.vender(id_bien, 2)))['1.1.08.003']).toBe(-10);
  });

  it('lo que no costó nada entra sin asiento', async () => {
    const id_bien = await c.producto();
    const regalo = await c.comprar({ id_bien, costo_total: '0', efectivo: undefined });
    expect(regalo.id_transaccion).toBeNull();
    expect(await c.hay(id_bien)).toEqual([10, 0]);
    expect((await c.anular('COMPRA', regalo.id_compra)).status).toBe(201);
    expect(await c.hay(id_bien)).toEqual([0, 0]);
  });
});

describe('Comprar para usar o equipar', () => {
  const uso = { destino: 'USO', clasificacion: 'GASTO_COMPRA_LIMPIEZA' };

  it('lo que es para usar va a gasto', async () => {
    const { id_transaccion } = await c.comprar({ ...uso, detalle: 'Detergente', cantidad: undefined });
    expect(await c.netos(id_transaccion)).toEqual({ '5.3.003': 50, [CUENTA.EFECTIVO]: -50 });
  });

  it('un insumo contado suma unidades, pero no valor: ya es gasto', async () => {
    const id_bien = await c.producto({ es_producto_tienda: false });
    const compra = await c.comprar({ ...uso, id_bien });
    expect(await c.netos(compra.id_transaccion)).toEqual({ '5.3.003': 50, [CUENTA.EFECTIVO]: -50 });
    expect(await c.hay(id_bien)).toEqual([10, 0]);
    expect((await c.anular('COMPRA', compra.id_compra)).status).toBe(201);
    expect(await c.hay(id_bien)).toEqual([0, 0]);
  });

  it('el mobiliario va a su cuenta de activo', async () => {
    const { id_transaccion } = await c.comprar({
      destino: 'ACTIVO',
      clasificacion: 'ACTIVO_COMPRA_SILLAS',
      detalle: 'Sillas',
      efectivo: undefined,
      banco: '50',
    });
    expect(await c.netos(id_transaccion)).toEqual({ '1.2.01.003': 50, [CUENTA.BANCO]: -50 });
  });

  it('el tipo debe corresponder al destino, y el producto también', async () => {
    const base = { cantidad: 1, costo_total: '5', efectivo: '5', detalle: 'Algo' };
    const pedir = (cambios: object) => c.fallo('compra', { ...base, ...cambios }, 'ADMINISTRACION');
    expect(await pedir({ destino: 'ACTIVO', clasificacion: 'GASTO_COMPRA_LIMPIEZA' })).toEqual([
      422,
      'OPCION_NO_VALIDA',
      'clasificacion',
    ]);
    expect(await pedir({ destino: 'USO', clasificacion: 'GASTO_SUELDOS' })).toEqual([
      422,
      'OPCION_NO_VALIDA',
      'clasificacion',
    ]);
    expect(await pedir({ ...uso, id_bien: await c.producto() })).toEqual([422, 'DESTINO_NO_CORRESPONDE', 'id_bien']);
    expect(await pedir({ destino: 'VENTA', id_bien: await c.producto({ es_producto_tienda: false }) })).toEqual([
      422,
      'DESTINO_NO_CORRESPONDE',
      'id_bien',
    ]);
  });
});

describe('Lo que no se acepta', () => {
  it('ni un pago que no suma, ni una deuda sin proveedor, ni una fecha imposible', async () => {
    const id_bien = await c.producto();
    const base = { destino: 'VENTA', id_bien, cantidad: 1, costo_total: '10' };
    const pedir = (cambios: object) => c.fallo('compra', { ...base, ...cambios }, 'ADMINISTRACION');
    expect(await pedir({})).toEqual([422, 'PAGO_NO_CUADRA', 'efectivo']);
    expect(await pedir({ efectivo: '10.01' })).toEqual([422, 'PAGO_NO_CUADRA', 'efectivo']);
    expect(await pedir({ por_pagar: '10' })).toEqual([400, 'DATO_OBLIGATORIO', 'id_proveedor']);
    expect(await pedir({ efectivo: '10', destino: undefined })).toEqual([400, 'DATO_OBLIGATORIO', 'destino']);
    expect(await pedir({ efectivo: '10', fecha_compra: '2099-01-01' })).toEqual([
      422,
      'FECHA_INVALIDA',
      'fecha_compra',
    ]);
    expect(await pedir({ efectivo: '10', fecha_compra: '2026-05-31' })).toEqual([
      422,
      'ANTES_DE_APERTURA',
      'fecha_compra',
    ]);
    expect(await c.hay(id_bien)).toEqual([0, 0]);
  });

  it('un mes cerrado no recibe compras, tampoco sin costo', async () => {
    await c.cerrarMes(7);
    const id_bien = await c.producto();
    const base = { destino: 'VENTA', id_bien, cantidad: 1, fecha_compra: '2026-07-10' };
    expect((await c.fallo('compra', { ...base, costo_total: '10', efectivo: '10' }, 'ADMINISTRACION'))[1]).toBe(
      'PERIODO_CERRADO',
    );
    expect((await c.fallo('compra', { ...base, costo_total: '0' }, 'ADMINISTRACION'))[1]).toBe('PERIODO_CERRADO');
  });

  it('doble envío: una compra, un asiento', async () => {
    const id_bien = await c.producto();
    const clave = randomUUID();
    const cuerpo = { destino: 'VENTA', id_bien, cantidad: 2, costo_total: '8', efectivo: '8' };
    const envios = await Promise.all([1, 2, 3].map(() => c.enviar('compra', cuerpo, 'ADMINISTRACION', clave)));
    expect(new Set(envios.map(({ body }) => body.data.id_transaccion)).size).toBe(1);
    expect(await c.hay(id_bien)).toEqual([2, 8]);
  });
});

describe('Pagar al proveedor', () => {
  it('cubre primero lo más antiguo, baja la deuda y no deja pagar de más', async () => {
    const id_proveedor = await c.proveedor();
    const deber = async (monto: string, fecha: string) =>
      c.comprar({
        id_bien: await c.producto(),
        id_proveedor,
        costo_total: monto,
        efectivo: undefined,
        por_pagar: monto,
        fecha_compra: fecha,
      });
    const nueva = await deber('30', HOY);
    const vieja = await deber('20.50', '2026-09-01');
    const mio = async () =>
      (await c.leer('por-pagar')).body.data.proveedores.find(
        (fila: { id_proveedor: string }) => fila.id_proveedor === id_proveedor,
      );
    expect(await mio()).toMatchObject({ por_compras: 50.5, total: 50.5 });

    const pago = await c.hecho(`proveedor/${id_proveedor}/pago`, { importe: '25', medio: 'BANCO' });
    expect(pago).toMatchObject({ saldo: 25.5 });
    expect(await c.netos(pago.id_transaccion)).toEqual({ [CUENTA.PROVEEDORES]: 25, [CUENTA.BANCO]: -25 });
    expect((await mio()).compras).toEqual([
      expect.objectContaining({ numero: nueva.numero, pagado: 4.5, saldo: 25.5 }),
    ]);
    expect(await c.fallo(`proveedor/${id_proveedor}/pago`, { importe: '25.51', medio: 'BANCO' })).toEqual([
      409,
      'MAYOR_AL_SALDO',
      'importe',
    ]);

    // La compra pagada no se anula sin antes anular su pago.
    const { body } = await c.anular('COMPRA', vieja.id_compra);
    expect([body.error.code, body.error.message ?? body.message]).toEqual([
      'COMPRA_CON_PAGOS',
      expect.stringContaining(pago.numero),
    ]);
    expect((await c.anular('PAGO_PROVEEDOR', pago.id_pago_proveedor)).status).toBe(201);
    expect(await mio()).toMatchObject({ total: 50.5 });
    expect((await c.anular('COMPRA', vieja.id_compra)).status).toBe(201);
    expect(await mio()).toMatchObject({ total: 30 });
  });

  it('dos pagos a la vez no superan lo que se debe', async () => {
    const id_proveedor = await c.proveedor();
    await c.comprar({ id_bien: await c.producto(), id_proveedor, efectivo: undefined, por_pagar: '50' });
    const pagar = () => c.enviar(`proveedor/${id_proveedor}/pago`, { importe: '30', medio: 'EFECTIVO' });
    expect((await Promise.all([pagar(), pagar()])).map(({ status }) => status).sort()).toEqual([201, 409]);
  });

  it('lo que suman los proveedores se compara con contabilidad, y se dice qué falta detallar', async () => {
    const { data } = (await c.leer('por-pagar')).body;
    expect(data.en_contabilidad).toBe(-(await c.saldo(CUENTA.PROVEEDORES)));
    // Los 455 de la apertura no dicen a quién se deben.
    expect(data.sin_detalle).toBe(455);
  });
});

describe('Corregir existencias', () => {
  const ajustar = (id_bien: number, contadas: number) =>
    c.hecho('ajuste-existencias', { id_bien, contadas, motivo: 'Se rompieron al limpiar' }, 'ADMINISTRACION');

  it('lo que falta va a gasto y lo que sobra a ingreso, a su costo', async () => {
    const id_bien = await c.producto();
    await c.comprar({ id_bien });
    const falta = await ajustar(id_bien, 7);
    expect(await c.netos(falta.id_transaccion)).toEqual({ [CUENTA.VARIOS]: 15, [CUENTA.EXISTENCIAS]: -15 });
    const sobra = await ajustar(id_bien, 8);
    expect(await c.netos(sobra.id_transaccion)).toEqual({ [CUENTA.EXISTENCIAS]: 5, [CUENTA.SOBRANTE]: -5 });
    expect(await c.hay(id_bien)).toEqual([8, 40]);
    expect((await c.anular('AJUSTE', sobra.id_ajuste)).status).toBe(201);
    expect((await c.anular('AJUSTE', falta.id_ajuste)).status).toBe(201);
    expect(await c.hay(id_bien)).toEqual([10, 50]);
    expect((await c.anular('AJUSTE', falta.id_ajuste)).body.error.code).toBe('DOCUMENTO_CONTABILIZADO');
  });

  it('sin motivo no se corrige', async () => {
    const id_bien = await c.producto();
    await c.comprar({ id_bien });
    expect(await c.fallo('ajuste-existencias', { id_bien, contadas: 1 }, 'ADMINISTRACION')).toEqual([
      400,
      'DATO_OBLIGATORIO',
      'motivo',
    ]);
  });

  it('un sobrante ya vendido no se anula', async () => {
    const id_bien = await c.producto();
    await c.comprar({ id_bien });
    const sobra = await ajustar(id_bien, 12);
    await c.vender(id_bien, 1);
    expect((await c.anular('AJUSTE', sobra.id_ajuste)).body.error.code).toBe('EXISTENCIAS_USADAS');
  });
});

describe('Anular una compra', () => {
  it('revierte asiento, existencias y deuda, también si se pide desde contabilidad', async () => {
    const id_bien = await c.producto();
    const id_proveedor = await c.proveedor();
    const antes = [await c.saldo(CUENTA.EXISTENCIAS), await c.saldo(CUENTA.PROVEEDORES)];
    const compra = await c.comprar({ id_bien, id_proveedor, efectivo: '20', por_pagar: '30' });
    await c.e.ok(
      'post',
      `contabilidad/transaccion/${compra.id_transaccion}/revert`,
      { motivo: 'Pedido equivocado' },
      { usuario: c.usuarios.CONTADOR, clave: randomUUID() },
    );
    expect([await c.saldo(CUENTA.EXISTENCIAS), await c.saldo(CUENTA.PROVEEDORES)]).toEqual(antes);
    expect(await c.hay(id_bien)).toEqual([0, 0]);
    const lista = (await c.leer(`documentos?buscar=${compra.numero}`)).body.data;
    expect(lista[0]).toMatchObject({ estado: 'ANULADO', por_pagar: 0, motivo_anulacion: 'Pedido equivocado' });
    // Se puede volver a comprar y vender lo mismo.
    await c.comprar({ id_bien });
    await c.vender(id_bien, 1);
  });

  it('con la mercadería ya vendida se explica qué hacer; devuelta la venta, sí se anula', async () => {
    const id_bien = await c.producto();
    const compra = await c.comprar({ id_bien });
    const venta = await c.vender(id_bien, 1);
    const { status, body } = await c.anular('COMPRA', compra.id_compra);
    expect([status, body.error.code]).toEqual([409, 'EXISTENCIAS_USADAS']);
    expect(await c.hay(id_bien)).toEqual([9, 45]);
    await c.e.ok(
      'post',
      `contabilidad/venta/${venta}/anular`,
      { motivo: 'Devolvió' },
      { usuario: c.usuarios.CONTADOR, clave: randomUUID() },
    );
    expect((await c.anular('COMPRA', compra.id_compra)).status).toBe(201);
    expect(await c.hay(id_bien)).toEqual([0, 0]);
  });

  it('con otra compra posterior sin vender, se anula solo la equivocada', async () => {
    const id_bien = await c.producto();
    const mala = await c.comprar({ id_bien, costo_total: '90', efectivo: '90' });
    const otra = await c.comprar({ id_bien });
    expect((await c.anular('COMPRA', mala.id_compra)).status).toBe(201);
    expect(await c.hay(id_bien)).toEqual([10, 50]);
    expect((await c.anular('COMPRA', otra.id_compra)).status).toBe(201);
  });

  it('vender y anular a la vez: gana uno y todo cuadra', async () => {
    const id_bien = await c.producto();
    const { id_compra } = await c.comprar({ id_bien });
    const [venta, anulacion] = await Promise.allSettled([c.vender(id_bien, 1), c.anular('COMPRA', id_compra)]);
    const anulada = anulacion.status === 'fulfilled' && anulacion.value.status === 201;
    expect([venta.status === 'fulfilled', anulada].filter(Boolean)).toHaveLength(1);
  });

  it('dos anulaciones a la vez o repetidas anulan una vez', async () => {
    const { id_compra } = await c.comprar({ id_bien: await c.producto() });
    const clave = randomUUID();
    const estados = (
      await Promise.all([
        c.anular('COMPRA', id_compra, 'CONTADOR', clave),
        c.anular('COMPRA', id_compra, 'CONTADOR', clave),
        c.anular('COMPRA', id_compra),
      ])
    ).map(({ status }) => status);
    expect(estados.filter((estado) => estado === 201).length).toBeLessThanOrEqual(2);
    const [{ n }] = await c.e.sql(
      `SELECT count(*) AS n FROM contabilidad.transaccion r JOIN contabilidad.compra q ON q.id_transaccion = r.id_transaccion_revertida WHERE q.id_compra = $1`,
      [id_compra],
    );
    expect(Number(n)).toBe(1);
  });

  it('solo contabilidad anula', async () => {
    const { id_compra } = await c.comprar({ id_bien: await c.producto() });
    for (const rol of ['ADMINISTRACION', 'CAJERO', 'AUDITOR_LECTURA'])
      expect((await c.anular('COMPRA', id_compra, rol)).status).toBe(403);
  });
});

describe('La base no deja romperlo por fuera', () => {
  it('ni editar la compra, ni su lote, ni su corrección', async () => {
    const id_bien = await c.producto();
    const { id_compra } = await c.comprar({ id_bien });
    const { id_ajuste } = await c.hecho(
      'ajuste-existencias',
      { id_bien, contadas: 9, motivo: 'Conteo' },
      'ADMINISTRACION',
    );
    for (const sql of [
      `UPDATE contabilidad.compra SET total = 1, efectivo = 1 WHERE id_compra = ${id_compra}`,
      `DELETE FROM contabilidad.compra WHERE id_compra = ${id_compra}`,
      `UPDATE inventario.bien_lote SET costo_compra_total = 1 WHERE id_bien = ${id_bien}`,
      `UPDATE inventario.bien_lote SET cantidad_compra = 99 WHERE id_bien = ${id_bien}`,
      `UPDATE inventario.bien_lote SET estado_registro = 'Inactivo' WHERE id_bien = ${id_bien}`,
      `UPDATE inventario.movimiento_detalle SET cantidad = 2 WHERE id_ajuste = ${id_ajuste}`,
      'TRUNCATE contabilidad.compra CASCADE',
    ])
      await expect(c.e.sql(sql)).rejects.toMatchObject({ code: '55000' });
    // Lo que no toca el dinero sí se corrige.
    await c.e.sql(`UPDATE inventario.bien_lote SET fecha_vencimiento = '2099-01-01' WHERE id_bien = $1`, [id_bien]);
  });

  it('el alta con todos los campos queda para contabilidad; un traspaso no la necesita', async () => {
    const id_bien = await c.producto();
    const lote = { id_bien, lote_codigo: 'X-1', fecha_compra: HOY, cantidad_compra: 1, costo_compra_unitario: 0 };
    const alta = (rol: string, ruta: string, cuerpo: object) =>
      c.e.llamar('post', ruta, cuerpo, { usuario: c.usuarios[rol] });
    const { status, body } = await alta('ADMINISTRACION', 'inventario/bien-lote', lote);
    expect([status, body.error.code]).toEqual([403, 'SIN_PERMISO']);
    expect((await alta('ADMINISTRACION', 'inventario/bien-lote/batch', { items: [lote] })).status).toBe(403);
    expect(
      (
        await alta('ADMINISTRACION', 'inventario/movimiento-detalle', {
          id_bien,
          cantidad: 1,
          tipo_movimiento: 'ENTRADA',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await alta('ADMINISTRACION', 'inventario/movimiento-detalle', {
          id_bien,
          cantidad: 1,
          tipo_movimiento: 'TRASPASO',
        })
      ).body.error.code,
    ).not.toBe('SIN_PERMISO');
  });
});

it('la misma compra sin producto también se avisa, aunque la envíen a la vez; anulada ya no cuenta', async () => {
  const luz = {
    destino: 'USO',
    clasificacion: 'GASTO_COMPRA_ELECTRICO',
    detalle: 'Focos',
    costo_total: '30',
    efectivo: '30',
  };
  const envios = await Promise.all([
    c.enviar('compra', luz, 'ADMINISTRACION'),
    c.enviar('compra', { ...luz, detalle: ' focos' }, 'DIRECCION'),
  ]);
  expect(envios.map(({ status }) => status).sort()).toEqual([201, 409]);
  expect(await c.fallo('compra', luz, 'ADMINISTRACION')).toEqual([409, 'YA_EXISTE', 'es_otra']);
  await c.hecho('compra', { ...luz, detalle: 'Cables' }, 'ADMINISTRACION');
  const primera = envios.find(({ status }) => status === 201)?.body.data;
  expect((await c.anular('COMPRA', primera.id_compra)).status).toBe(201);
  await c.hecho('compra', luz, 'ADMINISTRACION');
});
