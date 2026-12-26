import { hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';
import { unico } from '../etapa1/datos';
import { Fila } from '../etapa1/entorno';
import { abrirTienda, error, HOY, Tienda } from './caja';
import { crearUsuario } from './personas';

jest.setTimeout(240000);

const hace = (dias: number) => hoyLaPaz(new Date(Date.now() - dias * 24 * 60 * 60 * 1000));
let t: Tienda;

beforeAll(async () => {
  t = await abrirTienda('cierre_revision');
});
afterAll(() => t?.e.cerrar());

const importes = (fila: Fila) =>
  ['fondo_cambio', 'efectivo_cobrado', 'efectivo_esperado', 'efectivo_contado', 'diferencia'].map((campo) =>
    Number(fila[campo]),
  );

describe('Fondo de cambio', () => {
  it('lo esperado en el cajón es fondo + cobrado − anulado, y se guarda', async () => {
    const ana = await t.cajero();
    await t.vender(ana, 47.35, 5);
    await t.anular(await t.vender(ana, 20));
    const falta = await t.cerrar(ana, 150, { fondo_cambio: 100.1 });
    expect(error(falta)).toEqual([422, 'DATO_OBLIGATORIO', 'motivo_diferencia']);
    expect(falta.body.message).toContain('Sobran Bs 2.55: se esperaban Bs 147.45');
    const { data } = (await t.cerrar(ana, 147.45, { fondo_cambio: 100.1 })).body;
    expect(importes(data)).toEqual([100.1, 47.35, 147.45, 147.45, 0]);
    const visto = await t.e.ok('get', `cierres-caja/${data.id_cierre}`, undefined, { usuario: t.contador });
    expect(importes(visto)).toEqual(importes(data));
  });

  it('sin decirlo es cero: la pantalla que no lo envía sigue igual', async () => {
    for (const extra of [{}, { fondo_cambio: null }]) {
      const ana = await t.cajero();
      await t.vender(ana, 10);
      expect(importes((await t.cerrar(ana, 10, extra)).body.data)).toEqual([0, 10, 10, 10, 0]);
    }
  });

  it('cubre la devolución de una venta de otro día', async () => {
    const ana = await t.cajero();
    const venta = await t.vender(ana, 40, 0, { fecha: hace(1) });
    await t.anular(venta);
    expect(importes((await t.cerrar(ana, 60, { fondo_cambio: 100 })).body.data)).toEqual([100, -40, 60, 60, 0]);
  });

  it('un importe absurdo se rechaza y dice cuál es', async () => {
    const ana = await t.cajero();
    await t.vender(ana, 10);
    for (const mal of [-1, 0.001, 1e-7, 1e21, 100000000, '5']) {
      expect(error(await t.cerrar(ana, 10, { fondo_cambio: mal }))).toEqual([400, 'DATO_INVALIDO', 'fondo_cambio']);
      expect(error(await t.cerrar(ana, mal as number))).toEqual([400, 'DATO_INVALIDO', 'efectivo_contado']);
    }
  });
});

describe('Reabrir es solo de dirección', () => {
  it('ni el contador, ni con el permiso puesto a mano en su rol o en su cuenta', async () => {
    const [ana, contador] = [await t.cajero(), await crearUsuario(t.e, ['CONTADOR'])];
    await t.vender(ana, 10);
    const { id_cierre: id } = (await t.cerrar(ana, 10)).body.data;
    expect((await t.reabrir(id, contador)).status).toBe(403);
    await t.e.sql(
      `INSERT INTO seguridad.usuario_permiso (id_persona, id_permiso, permitido)
       SELECT $1, id_permiso, true FROM seguridad.permiso WHERE codigo = 'CAJA.CIERRES.REABRIR'`,
      [contador],
    );
    expect((await t.reabrir(id, contador)).status).toBe(403);
    expect((await t.reabrir(id, await crearUsuario(t.e, ['ADMIN_GENERAL']))).status).toBe(403);
    expect((await t.reabrir(id, t.direccion)).status).toBe(201);
  });
});

describe('Un motivo explica algo', () => {
  it.each(['\u200b\u200b\u200b', '...', ' - - ', 'ab', '\u2800\u2800\u2800'])('«%s» no', async (motivo) => {
    const ana = await t.cajero();
    await t.vender(ana, 10);
    const cierre = await t.cerrar(ana, 9, { motivo_diferencia: motivo });
    expect(error(cierre)).toEqual([422, 'DATO_OBLIGATORIO', 'motivo_diferencia']);
    const { id_cierre: id } = (await t.cerrar(ana, 9, { motivo_diferencia: 'Bs 1' })).body.data;
    expect(error(await t.reabrir(id, t.direccion, motivo))).toEqual([400, 'DATO_INVALIDO', 'motivo']);
  });
});

describe('Cajas sin cerrar', () => {
  it('por día, cajero y tienda: sale al vender, se va al cerrar y vuelve al reabrir', async () => {
    const [ana, otra] = [
      await t.cajero(),
      (
        await t.e.sql(
          `INSERT INTO infraestructura.tienda (codigo, nombre) VALUES ($1, 'Otra tienda') RETURNING id_tienda`,
          [unico('T')],
        )
      )[0].id_tienda,
    ];
    await t.vender(ana, 10, 2);
    await t.vender(ana, 7, 0, { id_tienda: Number(otra) });
    await t.anular(await t.vender(ana, 30, 0, { fecha: hace(1) }), { fecha_transaccion: hace(1) });
    await t.vender(ana, 5, 0, { fecha: hace(40) });
    const lista = async (filtros = '') => {
      const { body } = await t.sinCerrar(`&id_cajero=${ana}${filtros}`);
      expect(body.total).toBe(body.data.length);
      return body.data as Fila[];
    };
    const todas = await lista();
    expect(todas.map((c) => [c.fecha, c.ventas, c.anulaciones, Number(c.efectivo), Number(c.qr)])).toEqual([
      [HOY, 1, 0, 7, 0],
      [HOY, 1, 0, 10, 2],
      [hace(1), 1, 1, 0, 0],
    ]);
    expect(todas[0]).toMatchObject({ cajero: 'CAJERO Prueba', tienda: 'Otra tienda', reabierto: null });
    expect(await lista(`&desde=${hace(60)}`)).toHaveLength(4);
    expect(await lista(`&desde=${HOY}&hasta=${HOY}&id_tienda=${otra}`)).toHaveLength(1);

    const cierre = (await t.cerrar(ana, 7, { id_tienda: String(otra) })).body.data;
    await t.vender(ana, 1, 0, { id_tienda: Number(otra) });
    expect(await lista(`&desde=${HOY}`)).toHaveLength(1);
    await t.reabrir(cierre.id_cierre);
    const [vuelve] = await lista(`&id_tienda=${otra}`);
    expect([vuelve.reabierto, Number(vuelve.efectivo)]).toEqual([cierre.numero, 8]);
  });

  it('no es para el cajero, y un filtro desconocido no se ignora', async () => {
    expect((await t.sinCerrar('', await t.cajero())).status).toBe(403);
    expect(error(await t.sinCerrar('&cajero=1'))).toEqual([400, 'PARAMETRO_INVALIDO', 'cajero']);
    expect(error(await t.sinCerrar('&desde=2026-02-30'))).toEqual([400, 'FECHA_INVALIDA', 'desde']);
  });
});

it('con SQL directo tampoco se inventa un cierre que no coincide con la caja', async () => {
  const ana = await t.cajero();
  const venta = await t.vender(ana, 10);
  const insertar = (efectivo: number, extra = '', valores = '', contado?: number) => `
    WITH c AS (
      INSERT INTO contabilidad.cierre_caja (numero, id_cajero, id_tienda, fecha, ventas, anulaciones, efectivo_cobrado,
        qr_esperado, efectivo_contado${extra})
      VALUES ('CC-2000-0001', ${ana}, ${t.tienda}, '${HOY}', 1, 0, ${efectivo}, 0, ${efectivo}${valores}) RETURNING id_cierre)
    ${contado === undefined ? 'SELECT 1 FROM c' : `SELECT id_cierre FROM c`}`;
  for (const sql of [
    insertar(10),
    insertar(4),
    insertar(10, ', estado, revisado_en, revisado_por', `, 'REVISADO', now(), ${t.contador}`),
  ]) {
    await expect(t.e.sql(sql)).rejects.toThrow('no coincide con lo que se vendió');
  }
  await expect(
    t.e.db.transaction(async (manager) => {
      const [{ id_cierre }] = await manager.query(insertar(9, '', '', 0));
      await manager.query(`INSERT INTO contabilidad.cierre_caja_movimiento VALUES ($1, $2, 'COBRO', 9, 0)`, [
        id_cierre,
        venta,
      ]);
    }),
  ).rejects.toThrow('no coincide con lo que se vendió');
  expect((await t.cerrar(ana, 10)).status).toBe(201);
});

/** Si alguien está vendiendo o anulando en la caja de hoy: un cierre tendría que esperar. */
async function cajaOcupada(cajero: number): Promise<boolean> {
  const [{ ocupada }] = await t.e.sql(
    `SELECT NOT pg_try_advisory_xact_lock(hashtextextended(
       format('cpa.caja:%s/%s/%s', $1::bigint, $2::bigint, $3::date - DATE '2000-01-01'), 0)) AS ocupada`,
    [cajero, t.tienda, HOY],
  );
  return ocupada as boolean;
}

it('un cierre espera a la anulación que ya empezó', async () => {
  const ana = await t.cajero();
  const venta = await t.vender(ana, 10);
  const otra = t.e.db.createQueryRunner();
  await otra.connect();
  await otra.startTransaction();
  try {
    await otra.query(
      `INSERT INTO contabilidad.transaccion (tipo_transaccion, sub_tipo_transaccion, fecha_transaccion, glosa,
         id_transaccion_revertida, motivo_reversion, fecha_reversion)
       VALUES ('VENTA', 'REVERSO', $2::date, 'En curso', $1, 'Prueba', now())`,
      [venta, HOY],
    );
    expect(await cajaOcupada(ana)).toBe(true);
  } finally {
    await otra.rollbackTransaction();
    await otra.release();
  }
  expect(await cajaOcupada(ana)).toBe(false);
});

it('quien anula no toma la caja mientras espera la mercadería: con un cierre en medio la venta se detendría', async () => {
  const ana = await t.cajero();
  const venta = await t.vender(ana, 10);
  const otra = t.e.db.createQueryRunner();
  await otra.connect();
  await otra.startTransaction();
  const pausa = (ms: number) => new Promise((seguir) => setTimeout(seguir, ms));
  try {
    await otra.query(
      `SELECT 1 FROM inventario.bien WHERE id_bien = (SELECT id_bien FROM inventario.movimiento_detalle
        WHERE id_transaccion = $1) FOR NO KEY UPDATE`,
      [venta],
    );
    const vende = t.pedirVenta(ana, 5).then((r) => r);
    await pausa(300);
    const anula = t.anular(venta).then((r) => r);
    await pausa(300);
    const ocupada = await cajaOcupada(ana);
    const cierra = t.cerrar(ana, 10, { motivo_diferencia: 'Prueba' }).then((r) => r);
    await pausa(300);
    await otra.commitTransaction();
    expect((await Promise.all([vende, anula, cierra])).map(({ status }) => status)).toEqual([201, 201, 201]);
    expect(ocupada).toBe(false);
  } finally {
    if (otra.isTransactionActive) await otra.rollbackTransaction();
    await otra.release();
  }
});
