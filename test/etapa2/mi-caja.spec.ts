import { hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';
import { crearLote, crearProducto, stockDe } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { crearUsuario } from './personas';

jest.setTimeout(180000);

const HOY = hoyLaPaz();
let e: Entorno;
let ana: number;
let beto: number;
let contador: number;
let bien: number;
let deAna: number;
let deBeto: number;

const vender = async (usuario: number, efectivo: number, qr = 0): Promise<number> => {
  const cuerpo = {
    fecha: HOY,
    monto_efectivo: efectivo,
    monto_qr: qr,
    items: [{ id_bien: bien, cantidad: 1, precio_unitario: efectivo + qr }],
  };
  const venta = await e.ok('post', 'contabilidad/venta-producto/registrar', cuerpo, { usuario });
  return Number(venta.transaccion.id_transaccion);
};
const ver = (ruta: string, usuario: number) => e.llamar('get', `caja/${ruta}`, undefined, { usuario });
const idsDe = (filas: Fila[], campo = 'id_venta') => filas.map((fila) => Number(fila[campo])).sort((a, b) => a - b);

beforeAll(async () => {
  e = await crearEntorno('mi_caja', { permisosReales: true });
  [ana, beto, contador] = [
    await crearUsuario(e, ['CAJERO']),
    await crearUsuario(e, ['CAJERO']),
    await crearUsuario(e, ['CONTADOR']),
  ];
  bien = await crearProducto(e);
  await crearLote(e, bien, 50, 5);
  deAna = await vender(ana, 12, 8);
  deBeto = await vender(beto, 30);
});
afterAll(() => e?.cerrar());

it('cada cajero ve solo sus ventas: lista, conteo, búsqueda, resumen y exportación', async () => {
  for (const [usuario, propia, ajena, total] of [
    [ana, deAna, deBeto, 20],
    [beto, deBeto, deAna, 30],
  ]) {
    const { body } = await ver('ventas', usuario);
    expect([body.total, idsDe(body.data)]).toEqual([1, [propia]]);
    expect(idsDe((await ver(`ventas?search=${ajena}`, usuario)).body.data)).not.toContain(ajena);
    expect(idsDe((await ver('movimientos', usuario)).body.data)).toEqual([propia]);
    expect((await ver('resumen', usuario)).body.data).toMatchObject({ fecha: HOY, ventas: 1, anulaciones: 0 });
    expect(Number((await ver('resumen', usuario)).body.data.total)).toBe(total);
    const csv = (await ver('ventas/exportar', usuario)).text.trim().split('\r\n');
    expect(csv).toHaveLength(2);
    expect(csv[1]).toContain(String(propia));
  }
});

it('lo ajeno responde igual que lo que no existe', async () => {
  const sinRastro = ({ status, body }: { status: number; body: Fila }) => [status, body.message, body.error];
  for (const recurso of ['ventas', 'movimientos']) {
    const ajena = await ver(`${recurso}/${deBeto}`, ana);
    expect(ajena.status).toBe(404);
    expect(sinRastro(ajena)).toEqual(sinRastro(await ver(`${recurso}/999999999`, ana)));
  }
});

it('decir de quién son las ventas es un error, no un atajo', async () => {
  for (const filtro of [`id_usuario_creador=${beto}`, `id_cajero=${beto}`, `id_persona=${beto}`]) {
    expect((await ver(`ventas?${filtro}`, ana)).status).toBe(400);
  }
});

it('el detalle trae los productos vendidos, sin costos ni cuentas', async () => {
  const { body } = await ver(`ventas/${deAna}`, ana);
  expect(body.data.productos).toHaveLength(1);
  expect(Number(body.data.productos[0].id_bien)).toBe(bien);
  expect(JSON.stringify(body.data)).not.toMatch(/costo|cuenta|usuario/i);
});

it('no lee la contabilidad de todos, pero vende y elige tienda', async () => {
  for (const ruta of [
    'contabilidad/transaccion',
    `contabilidad/transaccion/${deAna}`,
    'contabilidad/transaccion-venta',
    'contabilidad/transaccion-detalle-venta',
    'contabilidad/transaccion-movimiento-cuenta',
    'contabilidad/reportes/libro-diario',
  ]) {
    expect([ruta, (await e.llamar('get', ruta, undefined, { usuario: ana })).status]).toEqual([ruta, 403]);
  }
  for (const ruta of ['inventario/catalogo-tienda', 'infraestructura/tienda?limit=100']) {
    expect([ruta, (await e.llamar('get', ruta, undefined, { usuario: ana })).status]).toEqual([ruta, 200]);
  }
});

it('la anulación la hace contabilidad y cada caja ve solo las suyas', async () => {
  const venta = await vender(ana, 7);
  const antes = await stockDe(e, bien);
  const motivo = { motivo: 'El cliente devolvió el producto' };
  for (const id of [venta, deBeto]) {
    expect((await e.llamar('post', `contabilidad/venta/${id}/anular`, motivo, { usuario: ana })).status).toBe(403);
  }
  await e.ok('post', `contabilidad/venta/${venta}/anular`, motivo, { usuario: contador });
  expect(await stockDe(e, bien)).toBe(antes + 1);
  const { data } = (await ver(`ventas/${venta}`, ana)).body;
  expect(data).toMatchObject({ estado: 'ANULADO', motivo_anulacion: motivo.motivo });
  expect(data.productos).toHaveLength(1);
  const { data: anulaciones } = (await ver('movimientos?tipo=anulacion', ana)).body;
  expect(anulaciones.map((m: Fila) => [Number(m.id_venta), Number(m.total)])).toEqual([[venta, -7]]);
  const { data: resumen } = (await ver('resumen', ana)).body;
  expect([resumen.ventas, resumen.anulaciones, Number(resumen.total)]).toEqual([2, 1, 20]);
  const id = anulaciones[0].id_movimiento;
  expect((await ver(`movimientos/${id}`, ana)).status).toBe(200);
  expect((await ver(`movimientos/${id}`, beto)).status).toBe(404);
  // Quien la anuló no la vendió: no aparece en su caja.
  expect((await ver('ventas', contador)).status).toBe(403);
});

it('una venta antigua sin autor no se le atribuye a nadie', async () => {
  const venta = await vender(ana, 5);
  await e.db.transaction(async (manager) => {
    await manager.query(`SET LOCAL session_replication_role = 'replica'`);
    await manager.query('UPDATE contabilidad.transaccion SET id_usuario_creador = NULL WHERE id_transaccion = $1', [
      venta,
    ]);
  });
  for (const usuario of [ana, beto]) expect((await ver(`ventas/${venta}`, usuario)).status).toBe(404);
});

it('un superusuario ve en «mi caja» lo suyo, no lo de todos', async () => {
  const jefe = await crearUsuario(e, [], { superUsuario: true });
  expect((await ver('ventas', jefe)).body).toMatchObject({ total: 0, data: [] });
});
