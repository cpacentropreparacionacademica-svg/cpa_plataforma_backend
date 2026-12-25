import { crearEntorno, Entorno } from './entorno';
import { crearLote, crearProducto, cuentaPorCodigo, netosPorCuenta, stockDe, unico } from './datos';

jest.setTimeout(180000);

const RUTA = 'contabilidad/venta-producto/registrar';
let e: Entorno;

beforeAll(async () => {
  e = await crearEntorno('tienda');
});
afterAll(async () => e?.cerrar());

const venta = (items: unknown[], monto: number, extra = {}) => ({
  fecha: '2026-07-10',
  monto_efectivo: monto,
  items,
  ...extra,
});

describe('Venta de tienda', () => {
  it('registra ingreso y costo en las cuentas de tienda', async () => {
    const bien = await crearProducto(e);
    await crearLote(e, bien, 10, 5);
    const data = await e.ok('post', RUTA, venta([{ id_bien: bien, cantidad: 2, precio_unitario: 12 }], 24));
    const netos = await netosPorCuenta(e, data.transaccion.id_transaccion);
    expect(netos).toMatchObject({ '4.1.07.001': -24, '5.16.001': 10 });
    expect(Object.keys(netos)).toHaveLength(4);
    expect(await stockDe(e, bien)).toBe(8);
  });

  it('ignora la cuenta contable que envía el cliente', async () => {
    const bien = await crearProducto(e);
    await crearLote(e, bien, 10, 5);
    const ajena = await cuentaPorCodigo(e, '4.1.05.001');
    const data = await e.ok(
      'post',
      RUTA,
      venta([{ id_bien: bien, cantidad: 1, precio_unitario: 12 }], 12, { id_cuenta_ingreso: ajena }),
    );
    const netos = await netosPorCuenta(e, data.transaccion.id_transaccion);
    expect(netos['4.1.05.001']).toBeUndefined();
    expect(netos['4.1.07.001']).toBe(-12);
  });

  it('suma las líneas del mismo producto antes de comprobar existencias', async () => {
    const bien = await crearProducto(e);
    await crearLote(e, bien, 5, 5);
    const linea = { id_bien: bien, cantidad: 3, precio_unitario: 12 };
    const respuesta = await e.llamar('post', RUTA, venta([linea, linea], 72));
    expect(respuesta.status).toBe(409);
    expect(respuesta.body.error).toMatchObject({ code: 'STOCK_INSUFICIENTE' });
    expect(await stockDe(e, bien)).toBe(5);
  });

  it('dos cajas a la vez no venden la misma última unidad', async () => {
    const bien = await crearProducto(e);
    await crearLote(e, bien, 3, 5);
    const respuestas = await Promise.all(
      Array.from({ length: 8 }, () =>
        e.llamar('post', RUTA, venta([{ id_bien: bien, cantidad: 1, precio_unitario: 12 }], 12)),
      ),
    );
    const estados = respuestas.map((respuesta) => respuesta.status).sort();
    expect(estados).toEqual([201, 201, 201, 409, 409, 409, 409, 409]);
    expect(await stockDe(e, bien)).toBe(0);
  });

  it('productos en orden cruzado no se bloquean mutuamente', async () => {
    const [a, b] = [await crearProducto(e), await crearProducto(e)];
    await crearLote(e, a, 50, 5);
    await crearLote(e, b, 50, 5);
    const linea = (id_bien: number) => ({ id_bien, cantidad: 1, precio_unitario: 12 });
    const respuestas = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        e.llamar('post', RUTA, venta(i % 2 ? [linea(a), linea(b)] : [linea(b), linea(a)], 24)),
      ),
    );
    expect(respuestas.map((respuesta) => respuesta.status)).toEqual(Array(8).fill(201));
    expect([await stockDe(e, a), await stockDe(e, b)]).toEqual([42, 42]);
  });

  it('el costo promedio pondera por cantidad y al agotar sale exactamente lo comprado', async () => {
    const bien = await crearProducto(e);
    await crearLote(e, bien, 1, 10);
    await crearLote(e, bien, 2, 3.34);
    let costo = 0;
    for (let i = 0; i < 3; i += 1) {
      const data = await e.ok('post', RUTA, venta([{ id_bien: bien, cantidad: 1, precio_unitario: 12 }], 12));
      costo += (await netosPorCuenta(e, data.transaccion.id_transaccion))['5.16.001'];
    }
    expect(costo).toBeCloseTo(16.68, 6);
    const [saldo] = await e.sql(
      `SELECT cantidad_disponible, valor_total FROM inventario.v_stock_bien WHERE id_bien = $1`,
      [bien],
    );
    expect([Number(saldo.cantidad_disponible), Number(saldo.valor_total)]).toEqual([0, 0]);
  });

  it.each([
    ['PEPS', 5 * 2 + 9],
    ['UEPS', 9 * 2 + 5],
  ])('%s consume los lotes en su orden', async (metodo_valuacion, esperado) => {
    const bien = await crearProducto(e, { metodo_valuacion });
    await crearLote(e, bien, 2, 5, '2026-05-02');
    await crearLote(e, bien, 2, 9, '2026-06-02');
    const data = await e.ok('post', RUTA, venta([{ id_bien: bien, cantidad: 3, precio_unitario: 12 }], 36));
    expect((await netosPorCuenta(e, data.transaccion.id_transaccion))['5.16.001']).toBe(esperado);
  });

  it('la base impide dejar existencias negativas aunque se escriba por SQL', async () => {
    const bien = await crearProducto(e);
    const lote = await crearLote(e, bien, 2, 5);
    await expect(
      e.sql(
        `INSERT INTO inventario.movimiento_detalle (id_bien, id_lote, cantidad, tipo_movimiento, costo_unitario)
         VALUES ($1, $2, 3, 'SALIDA', 5)`,
        [bien, lote],
      ),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(23514|P0001|55000)$/) });
  });
});

describe('Doble envío de una venta', () => {
  it('la misma clave registra una sola venta aunque lleguen a la vez', async () => {
    const bien = await crearProducto(e);
    await crearLote(e, bien, 10, 5);
    const clave = unico('venta-doble');
    const cuerpo = venta([{ id_bien: bien, cantidad: 1, precio_unitario: 12 }], 12);
    const respuestas = await Promise.all(Array.from({ length: 5 }, () => e.llamar('post', RUTA, cuerpo, { clave })));
    expect(respuestas.map((r) => r.status)).toEqual(Array(5).fill(201));
    expect(new Set(respuestas.map((r) => JSON.stringify(r.body.data))).size).toBe(1);
    expect(respuestas.filter((r) => r.headers['idempotency-replayed'] === 'true')).toHaveLength(4);
    expect(await stockDe(e, bien)).toBe(9);
  });

  it('la misma clave con otro contenido responde 409 y no registra nada', async () => {
    const bien = await crearProducto(e);
    await crearLote(e, bien, 10, 5);
    const clave = unico('venta-distinta');
    await e.ok('post', RUTA, venta([{ id_bien: bien, cantidad: 1, precio_unitario: 12 }], 12), { clave });
    const otra = await e.llamar('post', RUTA, venta([{ id_bien: bien, cantidad: 2, precio_unitario: 12 }], 24), {
      clave,
    });
    expect(otra.status).toBe(409);
    expect(otra.body.error.code).toBe('IDEMPOTENCIA_CONTENIDO_DISTINTO');
    expect(await stockDe(e, bien)).toBe(9);
  });

  it('la clave es de cada usuario y un envío fallido se puede reintentar', async () => {
    const bien = await crearProducto(e);
    const clave = unico('venta-usuario');
    const cuerpo = venta([{ id_bien: bien, cantidad: 1, precio_unitario: 12 }], 12);
    expect((await e.llamar('post', RUTA, cuerpo, { clave })).status).toBe(409);
    await crearLote(e, bien, 10, 5);
    await e.ok('post', RUTA, cuerpo, { clave });
    const [otra] = await e.sql(`INSERT INTO persona.persona (nombres) VALUES ('Otra caja') RETURNING id_persona`);
    await e.ok('post', RUTA, cuerpo, { clave, usuario: Number(otra.id_persona) });
    expect(await stockDe(e, bien)).toBe(8);
  });
});
