import { randomUUID } from 'crypto';
import { crearUsuario } from '../etapa2/personas';
import { Fila } from '../etapa1/entorno';
import { abrirCentro, Centro, HOY } from './centro';

jest.setTimeout(240000);
let c: Centro;
beforeAll(async () => {
  c = await abrirCentro('compras_caja');
});
afterAll(() => c?.e.cerrar());

/** Un cajero que hoy vendió Bs 60 en efectivo. */
const cajeroConVenta = async () => {
  const cajero = await crearUsuario(c.e, ['CAJERO']);
  const id_bien = await c.producto();
  await c.comprar({ id_bien, cantidad: 100 });
  await c.vender(id_bien, 5, cajero);
  return { cajero, caja: { id_cajero: cajero, id_tienda: c.tienda } };
};
const cerrar = (usuario: number, efectivo_contado: number, extra: Fila = {}) =>
  c.e.llamar('post', 'caja/cierres', { efectivo_contado, ...extra }, { usuario, clave: randomUUID() });
const dia = async (usuario: number) =>
  (await c.e.ok('get', `caja/cierres/dia?fecha=${HOY}`, undefined, { usuario })).cajas[0];
const gasto = {
  destino: 'USO',
  clasificacion: 'GASTO_COMPRA_LIMPIEZA',
  detalle: 'Escoba',
  costo_total: '15',
  efectivo: '15',
};

it('lo que se paga con efectivo de una caja se descuenta de su cierre', async () => {
  const { cajero, caja } = await cajeroConVenta();
  const opciones = (await c.leer(`compra/opciones?fecha=${HOY}`, 'ADMINISTRACION')).body.data;
  expect(opciones.cajas).toContainEqual(expect.objectContaining({ id_cajero: String(cajero), cerrada: false }));
  await c.comprar({ ...gasto, caja });
  await c.comprar(gasto); // De otro efectivo: no toca la caja.
  expect(await dia(cajero)).toMatchObject({
    ventas: 1,
    anulaciones: 0,
    salidas: 1,
    efectivo: '45.00',
    efectivo_salidas: '-15.00',
  });
  expect((await cerrar(cajero, 60)).body.error.code).toBe('DATO_OBLIGATORIO');
  const { status, body } = await cerrar(cajero, 45);
  expect(status).toBe(201);
  expect(body.data).toMatchObject({ efectivo_esperado: '45.00', efectivo_salidas: '-15.00', diferencia: '0.00' });
});

it('pagar con una caja ya cerrada avisa y queda como posterior; anularlo devuelve el efectivo', async () => {
  const { cajero, caja } = await cajeroConVenta();
  await cerrar(cajero, 60);
  const compra = await c.comprar({ ...gasto, caja });
  expect(compra.caja_cerrada).toBe(true);
  expect((await dia(cajero)).posteriores).toBe(1);
  await c.anular('COMPRA', compra.id_compra);
  const movimientos = await c.e.sql(
    `SELECT tipo, efectivo::float8 AS efectivo, posterior FROM contabilidad.v_movimiento_caja WHERE cajero = $1 ORDER BY id`,
    [cajero],
  );
  expect(movimientos).toEqual([
    { tipo: 'COBRO', efectivo: 60, posterior: false },
    { tipo: 'SALIDA', efectivo: -15, posterior: true },
    { tipo: 'DEVOLUCION', efectivo: 15, posterior: true },
  ]);
});

it('cuotas y pagos a proveedores también salen de la caja elegida', async () => {
  const { cajero, caja } = await cajeroConVenta();
  const id_proveedor = await c.proveedor();
  await c.comprar({ ...gasto, id_proveedor, efectivo: undefined, por_pagar: '15' });
  await c.hecho(`proveedor/${id_proveedor}/pago`, { importe: '10', medio: 'EFECTIVO', caja });
  const { id_deuda } = await c.hecho('deuda', {
    id_proveedor,
    motivo: 'PRESTAMO',
    medio: 'BANCO',
    monto: '100',
    plazo_meses: 5,
  });
  await c.hecho(`deuda/${id_deuda}/cuota`, { capital: '20', medio: 'EFECTIVO', caja });
  expect(await dia(cajero)).toMatchObject({ salidas: 2, efectivo: '30.00' });
  expect(await c.fallo(`deuda/${id_deuda}/cuota`, { capital: '1', medio: 'BANCO', caja })).toEqual([
    422,
    'REGLA_NO_CUMPLIDA',
    'caja',
  ]);
});

it('una caja sin movimiento ese día no se puede elegir', async () => {
  const caja = { id_cajero: await crearUsuario(c.e, ['CAJERO']), id_tienda: c.tienda };
  expect(await c.fallo('compra', { ...gasto, caja }, 'ADMINISTRACION')).toEqual([422, 'CAJA_SIN_MOVIMIENTOS', 'caja']);
});

it('cerrar mientras se paga: el cierre cuenta el pago o lo deja como posterior, nunca se pierde', async () => {
  const { cajero, caja } = await cajeroConVenta();
  await Promise.all([c.comprar({ ...gasto, caja }), cerrar(cajero, 60, { motivo_diferencia: 'Se pagó algo' })]);
  const [{ contados, total, posteriores }] = await c.e.sql(
    `SELECT count(*) FILTER (WHERE NOT posterior)::int AS contados, count(*) FILTER (WHERE posterior)::int AS posteriores, count(*)::int AS total
       FROM contabilidad.v_movimiento_caja WHERE cajero = $1`,
    [cajero],
  );
  expect([total, contados + posteriores]).toEqual([2, 2]);
});
