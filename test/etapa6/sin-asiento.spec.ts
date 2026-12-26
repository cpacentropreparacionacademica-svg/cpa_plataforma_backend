import { crearLote, cuentaPorCodigo, unico } from '../etapa1/datos';
import { descuadres } from '../etapa1/cuadre';
import { Fila } from '../etapa1/entorno';
import { abrirCentro, Centro, CUENTA } from './centro';

jest.setTimeout(240000);
let c: Centro;
beforeAll(async () => {
  c = await abrirCentro('sin_asiento');
});
afterAll(() => c?.e.cerrar());
afterEach(async () => {
  expect(await descuadres(c.e)).toEqual({});
  for (const cuenta of (await c.cuadre()).cuentas) expect(cuenta.sin_explicar).toBe(0);
});

const pendientes = async (origen = '') => (await c.leer(`sin-asiento?limit=500&origen=${origen}`)).body;
const uno = async (origen: string, id: unknown): Promise<Fila | undefined> =>
  (await pendientes(origen)).data.find((fila: Fila) => fila.id_origen === String(id));
const decidir = (origen: string, id: unknown, cambios: Fila) =>
  c.hecho('sin-asiento', { registros: [{ origen, id_origen: id }], nota: 'Revisado con el extracto', ...cambios });
const general = async () => (await c.cuadre()).cuentas.find((cuenta: Fila) => cuenta.codigo === CUENTA.EXISTENCIAS);

describe('Existencias anteriores', () => {
  it('se listan sin contabilizarlas, y el reporte explica la diferencia', async () => {
    const id_bien = await c.producto();
    const lote = await crearLote(c.e, id_bien, 10, 5, '2026-09-01');
    const antes = await general();
    expect(antes).toMatchObject({ inventario: 50, mayor: 0, diferencia: 50, sin_asiento: 50 });
    expect(await uno('LOTE', lote)).toMatchObject({ importe: 50, sentido: 'ENTRA', antes_de_apertura: false });

    await decidir('LOTE', lote, { decision: 'CONTABILIZAR', id_cuenta: await cuentaPorCodigo(c.e, CUENTA.BANCO) });
    expect(await uno('LOTE', lote)).toBeUndefined();
    expect(await general()).toMatchObject({ inventario: 50, mayor: 50, diferencia: 0, sin_asiento: 0 });
    const [{ id_transaccion, id_regularizacion, fecha }] = await c.e.sql(
      `SELECT * FROM contabilidad.regularizacion WHERE id_origen = $1`,
      [lote],
    );
    expect(fecha).toBe('2026-09-01');
    expect(await c.netos(id_transaccion)).toEqual({ [CUENTA.EXISTENCIAS]: 50, [CUENTA.BANCO]: -50 });
    await expect(
      c.e.sql('UPDATE inventario.bien_lote SET costo_compra_unitario = 9 WHERE id_lote = $1', [lote]),
    ).rejects.toMatchObject({ code: '55000' });

    // Anular la decisión no toca la mercadería: vuelve a la lista.
    expect((await c.anular('REVISION', id_regularizacion)).status).toBe(201);
    expect(await uno('LOTE', lote)).toMatchObject({ importe: 50 });
    expect(await c.hay(id_bien)).toEqual([10, 50]);

    await decidir('LOTE', lote, { decision: 'YA_REGISTRADO' });
    expect(await general()).toMatchObject({ diferencia: 50, sin_asiento: 0, ya_registrado: 50 });
  });

  it('un asiento a mano sobre existencias aparece como tal', async () => {
    const antes = await general();
    const cuentas = [await cuentaPorCodigo(c.e, CUENTA.EXISTENCIAS), await cuentaPorCodigo(c.e, CUENTA.BANCO)];
    await c.e.ok(
      'post',
      'contabilidad/transaccion/con-movimientos',
      {
        transaccion: { tipo_transaccion: 'GENERAL', glosa: 'Compra a mano' },
        movimientos: [
          { id_cuenta: cuentas[0], debe: 50, haber: 0 },
          { id_cuenta: cuentas[1], debe: 0, haber: 50 },
        ],
      },
      { usuario: c.usuarios.CONTADOR },
    );
    expect(await general()).toMatchObject({ mayor: antes.mayor + 50, diferencia: 0, asientos_sin_existencias: 50 });
    expect((await c.cuadre()).asientos).toContainEqual(
      expect.objectContaining({ glosa: 'Compra a mano', importe: 50 }),
    );
  });

  it('entradas y salidas sueltas también; la segunda revisión de lo mismo no pasa', async () => {
    const id_bien = await c.producto();
    await c.comprar({ id_bien });
    const mover = async (tipo: string) =>
      (
        await c.e.ok(
          'post',
          'inventario/movimiento-detalle',
          { id_bien, cantidad: 2, tipo_movimiento: tipo },
          { usuario: c.usuarios.ADMIN_GENERAL },
        )
      ).id_movimiento;
    const [entrada, salida] = [await mover('ENTRADA'), await mover('SALIDA')];
    expect([(await uno('MOVIMIENTO', entrada))?.sentido, (await uno('MOVIMIENTO', salida))?.sentido]).toEqual([
      'ENTRA',
      'SALE',
    ]);
    const id_cuenta = await cuentaPorCodigo(c.e, CUENTA.VARIOS);
    await decidir('MOVIMIENTO', salida, { decision: 'CONTABILIZAR', id_cuenta });
    const repetida = {
      registros: [{ origen: 'MOVIMIENTO', id_origen: salida }],
      decision: 'YA_REGISTRADO',
      nota: 'Otra vez',
    };
    expect(await c.fallo('sin-asiento', repetida)).toEqual([409, 'YA_REVISADO', 'registros.0.id_origen']);
    const aLaVez = await Promise.all(
      [1, 2].map(() =>
        c.enviar('sin-asiento', { ...repetida, registros: [{ origen: 'MOVIMIENTO', id_origen: entrada }] }),
      ),
    );
    expect(aLaVez.map(({ status }) => status).sort()).toEqual([201, 409]);
  });

  it('lo anterior a la apertura no se contabiliza en su fecha', async () => {
    const lote = await crearLote(c.e, await c.producto(), 1, 5, '2026-03-01');
    expect(await uno('LOTE', lote)).toMatchObject({ antes_de_apertura: true });
    const pedido = {
      registros: [{ origen: 'LOTE', id_origen: lote }],
      decision: 'CONTABILIZAR',
      nota: 'No estaba',
      id_cuenta: await cuentaPorCodigo(c.e, CUENTA.BANCO),
    };
    expect(await c.fallo('sin-asiento', pedido)).toEqual([422, 'ANTES_DE_APERTURA', 'fecha']);
    await c.hecho('sin-asiento', { ...pedido, fecha: '2026-10-01' });
  });
});

describe('Deudas anteriores', () => {
  it('no reciben cuotas hasta que el contador las revisa; después, sí', async () => {
    const id_proveedor = await c.proveedor();
    const [{ id_deuda }] = await c.e.sql(
      `INSERT INTO deuda.deuda (id_proveedor, monto_inicial, tasa_anual, tipo_tasa, plazo_meses, fecha_inicio, observaciones)
       VALUES ($1, 500, 0, 'SIMPLE', 5, '2026-08-01', $2) RETURNING id_deuda`,
      [id_proveedor, unico('Vieja')],
    );
    const [{ id_pago }] = await c.e.sql(
      `INSERT INTO deuda.pago (id_deuda, fecha_pago, capital_amortizado, interes_pagado) VALUES ($1, '2026-09-01', 100, 5) RETURNING id_pago`,
      [id_deuda],
    );
    expect((await c.fallo(`deuda/${id_deuda}/cuota`, { capital: '1', medio: 'BANCO' }))[1]).toBe(
      'DEUDA_SIN_CLASIFICAR',
    );
    const banco = await cuentaPorCodigo(c.e, CUENTA.BANCO);
    const cuotaVieja = {
      registros: [{ origen: 'CUOTA', id_origen: id_pago }],
      decision: 'CONTABILIZAR',
      nota: 'Pagada por banco',
      id_cuenta: banco,
    };
    expect((await c.fallo('sin-asiento', cuotaVieja))[1]).toBe('DEUDA_SIN_CLASIFICAR');

    await decidir('DEUDA', id_deuda, { decision: 'CONTABILIZAR', tipo: 'PRESTAMO', id_cuenta: banco });
    await c.hecho('sin-asiento', cuotaVieja);
    const revisiones = await c.e.sql(
      `SELECT * FROM contabilidad.regularizacion WHERE origen IN ('DEUDA', 'CUOTA') ORDER BY origen`,
    );
    expect(await c.netos(revisiones[1].id_transaccion)).toEqual({ [CUENTA.BANCO]: 500, [CUENTA.PRESTAMO]: -500 });
    expect(await c.netos(revisiones[0].id_transaccion)).toEqual({
      [CUENTA.AMORTIZACION]: 100,
      [CUENTA.INTERESES]: 5,
      [CUENTA.BANCO]: -105,
    });
    expect(await c.hecho(`deuda/${id_deuda}/cuota`, { capital: '400', medio: 'BANCO' })).toMatchObject({ saldo: 0 });

    expect((await c.anular('REVISION', revisiones[1].id_regularizacion)).body.error.code).toBe('DEUDA_CON_CUOTAS');
    const [nueva] = await c.e.sql(`SELECT id_pago FROM deuda.pago WHERE id_deuda = $1 AND id_transaccion IS NOT NULL`, [
      id_deuda,
    ]);
    await c.anular('CUOTA', nueva.id_pago);
    await c.anular('REVISION', revisiones[0].id_regularizacion);
    expect((await c.anular('REVISION', revisiones[1].id_regularizacion)).status).toBe(201);
    expect(await uno('DEUDA', id_deuda)).toMatchObject({ importe: 500 });
  });
});

it('ver la lista y el reporte no permite decidir', async () => {
  for (const ruta of ['sin-asiento', 'inventario-y-mayor', 'documentos']) {
    expect((await c.leer(ruta, 'AUDITOR_LECTURA')).status).toBe(200);
    expect((await c.leer(ruta, 'CAJERO')).status).toBe(403);
  }
  for (const rol of ['ADMINISTRACION', 'AUDITOR_LECTURA', 'DIRECCION'])
    expect((await c.enviar('sin-asiento', {}, rol)).status).toBe(403);
});
