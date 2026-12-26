import { hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';
import { crearLote, crearProducto, unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { crearUsuario } from './personas';

jest.setTimeout(240000);

const HOY = hoyLaPaz();
let e: Entorno;
let bien: number;
let contador: number;
let direccion: number;

const vender = (usuario: number, efectivo: number) =>
  e.llamar(
    'post',
    'contabilidad/venta-producto/registrar',
    { fecha: HOY, monto_efectivo: efectivo, items: [{ id_bien: bien, cantidad: 1, precio_unitario: efectivo }] },
    { usuario },
  );
const cerrar = (usuario: number, efectivo_contado: number, clave?: string) =>
  e.llamar('post', 'caja/cierres', { efectivo_contado, motivo_diferencia: 'Prueba' }, { usuario, clave });
const anular = (id: unknown) =>
  e.llamar('post', `contabilidad/venta/${String(id)}/anular`, { motivo: 'Devolución' }, { usuario: contador });

/** Ni un boliviano sin lugar: cada movimiento está contado en el cierre o señalado como posterior. */
async function comprobar(usuario: number) {
  const [caja] = await e.sql(
    `SELECT c.efectivo_esperado, c.ventas + c.anulaciones AS contados,
            (SELECT COALESCE(SUM(d.efectivo), 0) FROM contabilidad.cierre_caja_movimiento d WHERE d.id_cierre = c.id_cierre) AS guardado,
            (SELECT COUNT(*)::int FROM contabilidad.cierre_caja_movimiento d WHERE d.id_cierre = c.id_cierre) AS filas,
            (SELECT COALESCE(SUM(m.efectivo), 0) FROM contabilidad.v_movimiento_caja m WHERE m.cajero = $1 AND m.posterior) AS posterior,
            (SELECT COUNT(*)::int FROM contabilidad.v_movimiento_caja m WHERE m.cajero = $1 AND m.posterior) AS posteriores,
            (SELECT SUM(m.efectivo) FROM contabilidad.v_movimiento_caja m WHERE m.cajero = $1) AS real,
            (SELECT COUNT(*)::int FROM contabilidad.v_movimiento_caja m WHERE m.cajero = $1) AS todos
       FROM contabilidad.cierre_caja c WHERE c.id_cajero = $1 AND c.estado <> 'REABIERTO'`,
    [usuario],
  );
  expect(Number(caja.guardado)).toBe(Number(caja.efectivo_esperado));
  expect(caja.filas).toBe(caja.contados);
  expect(Number(caja.efectivo_esperado) + Number(caja.posterior)).toBe(Number(caja.real));
  expect(caja.filas + caja.posteriores).toBe(caja.todos);
  return caja;
}

beforeAll(async () => {
  e = await crearEntorno('cierre_caja_carrera', { permisosReales: true });
  contador = await crearUsuario(e, ['CONTADOR']);
  direccion = await crearUsuario(e, ['DIRECCION']);
  bien = await crearProducto(e);
  await crearLote(e, bien, 5000, 5);
});
afterAll(() => e?.cerrar());

it('venta y cierre a la vez: cada venta queda contada o señalada, y avisa si llegó tarde', async () => {
  for (let ronda = 0; ronda < 6; ronda += 1) {
    const ana = await crearUsuario(e, ['CAJERO']);
    await vender(ana, 10);
    const [cierre, ...ventas] = await Promise.all([cerrar(ana, 10), ...[1, 2, 3, 4].map((n) => vender(ana, n))]);
    expect([cierre.status, ...ventas.map(({ status }) => status)]).toEqual([201, 201, 201, 201, 201]);
    const caja = await comprobar(ana);
    const avisadas = ventas.filter(({ body }) => body.data.warnings.length > 0);
    expect(avisadas).toHaveLength(caja.posteriores);
  }
});

it('anulación y cierre a la vez: tampoco se pierde', async () => {
  for (let ronda = 0; ronda < 6; ronda += 1) {
    const ana = await crearUsuario(e, ['CAJERO']);
    const venta = (await vender(ana, 10)).body.data.transaccion.id_transaccion;
    await vender(ana, 20);
    const [cierre, anulada] = await Promise.all([cerrar(ana, 30), anular(venta)]);
    expect([cierre.status, anulada.status < 300]).toEqual([201, true]);
    expect(Number((await comprobar(ana)).real)).toBe(20);
  }
});

it('el cierre espera a una venta que ya empezó, y la cuenta', async () => {
  const ana = await crearUsuario(e, ['CAJERO']);
  await vender(ana, 10);
  const otra = e.db.createQueryRunner();
  await otra.connect();
  await otra.startTransaction();
  try {
    // La venta en curso, copiada de la anterior: escrita y todavía sin confirmar.
    const [{ id }] = await otra.query(
      `INSERT INTO contabilidad.transaccion (tipo_transaccion, sub_tipo_transaccion, fecha_transaccion, glosa, id_usuario_creador)
       SELECT tipo_transaccion, sub_tipo_transaccion, fecha_transaccion, 'En curso', id_usuario_creador
         FROM contabilidad.transaccion WHERE id_usuario_creador = $1 RETURNING id_transaccion AS id`,
      [ana],
    );
    await otra.query(
      `INSERT INTO contabilidad.transaccion_venta (id_transaccion, id_tienda, fecha_venta, cantidad_total, monto_subtotal,
         monto_total, monto_efectivo, monto_qr)
       SELECT $1, v.id_tienda, v.fecha_venta, 1, 7, 7, 7, 0 FROM contabilidad.transaccion_venta v
         JOIN contabilidad.transaccion t USING (id_transaccion) WHERE t.id_usuario_creador = $2`,
      [id, ana],
    );
    let respondio = false;
    const cierre = cerrar(ana, 17).then((respuesta) => {
      respondio = true;
      return respuesta;
    });
    await new Promise((seguir) => setTimeout(seguir, 700));
    expect(respondio).toBe(false);
    // Sin movimientos contables no cuadra: aquí solo se mide la espera.
    await otra.query(`SET LOCAL session_replication_role = 'replica'`);
    await otra.query('SET CONSTRAINTS ALL IMMEDIATE').catch(() => undefined);
    await otra.commitTransaction();
    expect(Number((await cierre).body.data.efectivo_esperado)).toBe(17);
  } finally {
    if (otra.isTransactionActive) await otra.rollbackTransaction();
    await otra.release();
  }
});

it('doble toque: un solo cierre, con clave y sin clave', async () => {
  const [ana, beto] = [await crearUsuario(e, ['CAJERO']), await crearUsuario(e, ['CAJERO'])];
  await vender(ana, 10);
  await vender(beto, 10);
  const clave = unico('doble-cierre');
  const iguales = await Promise.all([1, 2, 3, 4].map(() => cerrar(ana, 10, clave)));
  expect(iguales.map(({ status }) => status)).toEqual([201, 201, 201, 201]);
  expect(new Set(iguales.map(({ body }) => body.data.numero)).size).toBe(1);
  const sueltos = await Promise.all([1, 2, 3, 4].map(() => cerrar(beto, 10)));
  expect(sueltos.map(({ status }) => status).sort()).toEqual([201, 409, 409, 409]);
});

it('muchas cajas a la vez reciben números seguidos y distintos', async () => {
  const cajeros: number[] = [];
  for (let i = 0; i < 8; i += 1) cajeros.push(await crearUsuario(e, ['CAJERO']));
  for (const cajero of cajeros) await vender(cajero, 10);
  const cierres = await Promise.all(cajeros.map((cajero) => cerrar(cajero, 10)));
  const numeros = cierres.map(({ body }) => Number(body.data.numero.split('-')[2])).sort((a, b) => a - b);
  expect(numeros).toEqual(numeros.map((_, i) => numeros[0] + i));
});

it('reabrir, volver a cerrar y vender a la vez no deja dos cierres ni pierde ventas', async () => {
  for (let ronda = 0; ronda < 4; ronda += 1) {
    const ana = await crearUsuario(e, ['CAJERO']);
    await vender(ana, 10);
    const id = (await cerrar(ana, 10)).body.data.id_cierre;
    const reabrir = () =>
      e.llamar('post', `cierres-caja/${id}/reabrir`, { motivo: 'Recontar' }, { usuario: direccion });
    const [r1, r2, ...resto] = await Promise.all([reabrir(), reabrir(), vender(ana, 5), vender(ana, 6)]);
    expect([r1.status, r2.status].sort()).toEqual([201, 409]);
    expect(resto.map(({ status }) => status)).toEqual([201, 201]);
    const nuevos = await Promise.all([cerrar(ana, 21), cerrar(ana, 21), vender(ana, 1)]);
    expect(
      nuevos
        .slice(0, 2)
        .map(({ status }) => status)
        .sort(),
    ).toEqual([201, 409]);
    await comprobar(ana);
    const [{ n }] = (await e.sql(
      `SELECT COUNT(*)::int AS n FROM contabilidad.cierre_caja WHERE id_cajero = $1 AND estado = 'CERRADO'`,
      [ana],
    )) as Fila[];
    expect(n).toBe(1);
  }
});
