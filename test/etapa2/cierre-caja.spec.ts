import { hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';
import { unico } from '../etapa1/datos';
import { Fila } from '../etapa1/entorno';
import { abrirTienda, error, HOY, Tienda } from './caja';

jest.setTimeout(240000);

const AYER = hoyLaPaz(new Date(Date.now() - 24 * 60 * 60 * 1000));
const MANANA = hoyLaPaz(new Date(Date.now() + 24 * 60 * 60 * 1000));
let t: Tienda;

beforeAll(async () => {
  t = await abrirTienda('cierre_caja');
});
afterAll(() => t?.e.cerrar());

describe('Cerrar mi caja', () => {
  it('lo esperado sale de mis ventas y anulaciones; el cajero solo dice cuánto contó', async () => {
    const [ana, beto] = [await t.cajero(), await t.cajero()];
    await t.vender(ana, 12, 8);
    const devuelta = await t.vender(ana, 30);
    await t.vender(beto, 500);
    expect((await t.anular(devuelta)).status).toBeLessThan(300);

    const [antes] = await t.dia(ana);
    expect([antes.ventas, antes.anulaciones, Number(antes.efectivo), Number(antes.qr), antes.id_cierre]).toEqual([
      2,
      1,
      12,
      8,
      null,
    ]);
    const { status, body } = await t.cerrar(ana, 12);
    expect(status).toBe(201);
    expect(body.data).toMatchObject({ fecha: HOY, estado: 'CERRADO', ventas: 2, anulaciones: 1, posteriores: 0 });
    expect(body.data.numero).toMatch(/^CC-\d{4}-\d{4}$/);
    expect(['efectivo_esperado', 'qr_esperado', 'diferencia'].map((campo) => Number(body.data[campo]))).toEqual([
      12, 8, 0,
    ]);
    expect((await t.dia(ana))[0].id_cierre).toBe(body.data.id_cierre);
  });

  it('lo esperado no se acepta del cajero', async () => {
    const ana = await t.cajero();
    await t.vender(ana, 10);
    for (const campo of ['efectivo_esperado', 'diferencia', 'id_cajero', 'estado']) {
      expect(error(await t.cerrar(ana, 10, { [campo]: 1 }))).toEqual([400, 'DATO_INVALIDO', campo]);
    }
  });

  it('una diferencia pide su motivo y queda guardada, sin asiento', async () => {
    const ana = await t.cajero();
    await t.vender(ana, 50);
    const asientos = async () => (await t.e.sql('SELECT COUNT(*)::int AS n FROM contabilidad.transaccion'))[0].n;
    const antes = await asientos();
    const sinMotivo = await t.cerrar(ana, 47.5);
    expect(error(sinMotivo)).toEqual([422, 'DATO_OBLIGATORIO', 'motivo_diferencia']);
    expect(sinMotivo.body.message).toContain('Faltan Bs 2.50');
    expect(error(await t.cerrar(ana, 47.5, { motivo_diferencia: '   ' }))[0]).toBe(422);
    const { body } = await t.cerrar(ana, 47.5, { motivo_diferencia: 'Di mal un cambio' });
    expect([Number(body.data.diferencia), body.data.motivo_diferencia]).toEqual([-2.5, 'Di mal un cambio']);
    expect(await asientos()).toBe(antes);
  });

  it('explica lo que está mal', async () => {
    const ana = await t.cajero();
    expect(error(await t.cerrar(ana, 0))).toEqual([422, 'CAJA_SIN_MOVIMIENTOS', 'fecha']);
    await t.vender(ana, 10);
    expect(error(await t.cerrar(ana, 10, { fecha: MANANA }))).toEqual([422, 'FECHA_INVALIDA', 'fecha']);
    expect(error(await t.cerrar(ana, 10, { fecha: '2026-02-30' }))).toEqual([400, 'FECHA_INVALIDA', 'fecha']);
    for (const mal of [-1, 10.555, '10', null]) {
      expect(error(await t.cerrar(ana, mal as number))).toEqual([400, 'DATO_INVALIDO', 'efectivo_contado']);
    }
    expect(error(await t.cerrar(ana, 10, { id_tienda: 999999999 }))).toEqual([422, 'CAJA_SIN_MOVIMIENTOS', 'fecha']);
  });

  it('con ventas en dos tiendas cierra cada caja por separado', async () => {
    const ana = await t.cajero();
    const [otra] = await t.e.sql(
      `INSERT INTO infraestructura.tienda (codigo, nombre) VALUES ($1, 'Segunda') RETURNING id_tienda`,
      [unico('T')],
    );
    await t.vender(ana, 10);
    await t.vender(ana, 25, 0, { id_tienda: Number(otra.id_tienda) });
    // Con dos tiendas activas la venta también debe decir en cuál fue.
    expect(error(await t.pedirVenta(ana, 5, 0, { id_tienda: undefined }))).toEqual([
      400,
      'VARIAS_TIENDAS',
      'id_tienda',
    ]);
    expect(error(await t.cerrar(ana, 10))).toEqual([400, 'VARIAS_TIENDAS', 'id_tienda']);
    expect((await t.cerrar(ana, 10, { id_tienda: t.tienda })).status).toBe(201);
    expect((await t.cerrar(ana, 25, { id_tienda: otra.id_tienda })).status).toBe(201);
    expect((await t.dia(ana)).every(({ id_cierre }) => id_cierre)).toBe(true);
  });

  it('un día anterior se puede cerrar tarde; una anulación de hoy pertenece a hoy', async () => {
    const ana = await t.cajero();
    const venta = await t.vender(ana, 40, 0, { fecha: AYER });
    expect((await t.cerrar(ana, 40, { fecha: AYER })).status).toBe(201);
    await t.anular(venta, { fecha: HOY });
    const [hoy] = await t.dia(ana);
    expect([hoy.ventas, hoy.anulaciones, Number(hoy.efectivo)]).toEqual([0, 1, -40]);
    const { data } = (await t.e.llamar('get', `caja/cierres?desde=${AYER}&hasta=${AYER}`, undefined, { usuario: ana }))
      .body;
    expect(data.map((c: Fila) => c.posteriores)).toEqual([0]);
  });
});

describe('Cerrado es cerrado', () => {
  it('no se cierra dos veces; el reenvío con la misma clave devuelve el mismo cierre', async () => {
    const ana = await t.cajero();
    await t.vender(ana, 10);
    const clave = unico('cierre-caja');
    const primera = await t.cerrar(ana, 10, {}, clave);
    const repetida = await t.cerrar(ana, 10, {}, clave);
    expect([repetida.status, repetida.body.data, repetida.headers['idempotency-replayed']]).toEqual([
      201,
      primera.body.data,
      'true',
    ]);
    expect(error(await t.cerrar(ana, 11, {}, clave))).toEqual([409, 'IDEMPOTENCIA_CONTENIDO_DISTINTO', null]);
    expect(error(await t.cerrar(ana, 10))).toEqual([409, 'CAJA_YA_CERRADA', 'fecha']);
  });

  it('ni con SQL directo se edita, se borra o se le agrega lo contado', async () => {
    const ana = await t.cajero();
    const venta = await t.vender(ana, 10);
    const { id_cierre: id } = (await t.cerrar(ana, 10)).body.data;
    for (const sql of [
      `UPDATE contabilidad.cierre_caja SET efectivo_contado = 9, motivo_diferencia = 'otro' WHERE id_cierre = ${id}`,
      `UPDATE contabilidad.cierre_caja SET estado = 'REVISADO', revisado_en = now(), revisado_por = ${t.contador},
         efectivo_contado = 11, motivo_diferencia = 'otro' WHERE id_cierre = ${id}`,
      `DELETE FROM contabilidad.cierre_caja WHERE id_cierre = ${id}`,
      `INSERT INTO contabilidad.cierre_caja_movimiento VALUES (${id}, 999999, 'COBRO', 1, 0)`,
      `UPDATE contabilidad.cierre_caja_movimiento SET efectivo = 1 WHERE id_cierre = ${id}`,
      `DELETE FROM contabilidad.cierre_caja_movimiento WHERE id_transaccion = ${venta}`,
      'TRUNCATE contabilidad.cierre_caja_movimiento',
    ]) {
      await expect(t.e.sql(sql)).rejects.toThrow();
    }
    await expect(
      t.e.sql(
        `UPDATE contabilidad.cierre_caja SET estado = 'REVISADO', revisado_en = now(), revisado_por = id_cajero
          WHERE id_cierre = $1`,
        [id],
      ),
    ).rejects.toThrow('ck_cierre_caja_funciones');
  });

  it('lo que pasa después se acepta y se señala como posterior', async () => {
    const ana = await t.cajero();
    const primera = await t.vender(ana, 10);
    const { id_cierre: id, numero } = (await t.cerrar(ana, 10)).body.data;
    const tarde = await t.pedirVenta(ana, 7, 3);
    expect(tarde.body.data.warnings).toEqual([expect.stringContaining(numero)]);
    await t.anular(primera);

    const { body } = await t.e.llamar('get', `cierres-caja/${id}`, undefined, { usuario: t.contador });
    expect(body.data).toMatchObject({ posteriores: 2, requiere_revision: true, ventas: 1, anulaciones: 0 });
    expect([Number(body.data.posteriores_efectivo), Number(body.data.posteriores_qr)]).toEqual([-3, 3]);
    expect(Number(body.data.efectivo_esperado)).toBe(10);
    expect(body.data.movimientos.map((m: Fila) => [m.tipo, Number(m.efectivo), m.posterior_al_cierre])).toEqual([
      ['COBRO', 10, false],
      ['COBRO', 7, true],
      ['ANULACION', -10, true],
    ]);
    const { data } = (await t.e.llamar('get', 'caja/movimientos', undefined, { usuario: ana })).body;
    expect(data.map((m: Fila) => m.posterior_al_cierre)).toEqual([true, true, false]);
  });
});
