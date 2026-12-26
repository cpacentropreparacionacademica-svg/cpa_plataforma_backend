import { spawnSync } from 'child_process';
import path from 'path';
import { ROLES } from '../../src/common/permisos/roles.catalogo';
import { descuadres } from '../etapa1/cuadre';
import { cuentaPorCodigo, unico } from '../etapa1/datos';
import { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { abrirCentro, Centro, CUENTA, HOY } from './centro';

jest.setTimeout(240000);
let c: Centro;
beforeAll(async () => {
  c = await abrirCentro('revision_asientos');
});
afterAll(() => c?.e.cerrar());
afterEach(async () => {
  expect(await descuadres(c.e)).toEqual({});
  for (const cuenta of (await c.cuadre()).cuentas)
    expect([cuenta.codigo, cuenta.sin_explicar]).toEqual([cuenta.codigo, 0]);
});

const OTRA = '2.1.02.002';
const activar = (codigo: string) =>
  c.e.sql(`UPDATE contabilidad.cuenta SET estado_registro = 'Activo' WHERE codigo = $1`, [codigo]);
const configurar = (codigo: string, cuenta: string) =>
  c.e.sql(
    `UPDATE contabilidad.configuracion_cuenta_operativa SET id_cuenta = (SELECT id_cuenta FROM contabilidad.cuenta WHERE codigo = $2) WHERE codigo = $1`,
    [codigo, cuenta],
  );
const manana = () => new Date(Date.parse(`${HOY}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

it('una salida que empezó antes de la compra, pero usó su costo, impide anularla', async () => {
  const id_bien = await c.producto({ controla_inventario_loteable: false, controla_inventario_no_loteable: true });
  await c.comprar({ id_bien });
  const salida = c.e.db.createQueryRunner();
  await salida.startTransaction();
  await salida.query('SELECT now()');
  const compra = await c.comprar({ id_bien, costo_total: '90', efectivo: '90' });
  await salida.query(
    `INSERT INTO inventario.movimiento_detalle (id_bien, cantidad, tipo_movimiento) VALUES ($1, 4, 'SALIDA')`,
    [id_bien],
  );
  await salida.commitTransaction();
  await salida.release();
  expect(await c.hay(id_bien)).toEqual([16, 112]);
  const { status, body } = await c.anular('COMPRA', compra.id_compra);
  expect([status, body.error?.code]).toEqual([409, 'EXISTENCIAS_USADAS']);
});

it('cambiar la cuenta de proveedores entre la compra y el pago no parte lo que se debe', async () => {
  await activar(OTRA);
  const id_proveedor = await c.proveedor();
  const [antes, otra] = [await c.saldo(CUENTA.PROVEEDORES), await c.saldo(OTRA)];
  const porPagar = async () => (await c.leer('por-pagar')).body.data;
  const { sin_detalle } = await porPagar();
  const deber = () =>
    c.comprar({
      id_bien: null,
      producto: { nombre: unico('Regla'), precio: '9' },
      efectivo: null,
      por_pagar: '50',
      id_proveedor,
    });
  await deber();
  try {
    await configurar('PASIVO_PROVEEDORES', OTRA);
    await deber();
    expect(await porPagar()).toMatchObject({ sin_detalle });
    const pago = await c.hecho(`proveedor/${id_proveedor}/pago`, { importe: '80', medio: 'BANCO' });
    expect([await c.saldo(CUENTA.PROVEEDORES), await c.saldo(OTRA)]).toEqual([antes, otra - 20]);
    expect(await c.netos(pago.id_transaccion)).toEqual({ [CUENTA.PROVEEDORES]: 50, [OTRA]: 30, [CUENTA.BANCO]: -80 });
    expect(await porPagar()).toMatchObject({ sin_detalle });
  } finally {
    await configurar('PASIVO_PROVEEDORES', CUENTA.PROVEEDORES);
  }
  expect(await porPagar()).toMatchObject({ sin_detalle });
});

it('cambiar la cuenta de existencias de un producto se explica: no es un descuadre sin causa', async () => {
  const id_bien = await c.producto();
  await activar('1.1.08.003');
  const otra = await cuentaPorCodigo(c.e, '1.1.08.003');
  await c.comprar({ id_bien });
  await c.e.sql('UPDATE inventario.bien SET id_cuenta_existencias = $2 WHERE id_bien = $1', [id_bien, otra]);
  const { cuentas, asientos } = await c.cuadre();
  expect(cuentas.find((cuenta: Fila) => cuenta.codigo === '1.1.08.003')).toMatchObject({
    diferencia: 50,
    en_otra_cuenta: 50,
    asientos_sin_existencias: 0,
  });
  expect(cuentas.find((cuenta: Fila) => cuenta.codigo === CUENTA.EXISTENCIAS)).toMatchObject({
    en_otra_cuenta: -50,
    asientos_sin_existencias: 0,
  });
  expect(asientos).toEqual([]);
  await c.e.sql('UPDATE inventario.bien SET id_cuenta_existencias = NULL WHERE id_bien = $1', [id_bien]);
});

it('lo que no tuvo asiento no se anula con fecha futura ni anterior al documento', async () => {
  const id_bien = await c.producto();
  const { id_compra } = await c.comprar({ id_bien, costo_total: '0', efectivo: null });
  const anular = (fecha: string) =>
    c.fallo(`documentos/COMPRA/${id_compra}/anular`, { motivo: 'Se registró mal', fecha });
  expect(await anular(manana())).toEqual([422, expect.any(String), 'fecha']);
  expect(await anular('2026-01-02')).toEqual([422, expect.any(String), 'fecha']);
  expect((await c.anular('COMPRA', id_compra)).status).toBe(201);
});

describe('Registros sin asiento', () => {
  const deudaAnterior = async (monto: number, fecha: string) => {
    const [{ id_deuda }] = await c.e.sql(
      `INSERT INTO deuda.deuda (id_proveedor, monto_inicial, tasa_anual, tipo_tasa, plazo_meses, fecha_inicio) VALUES ($1, $2, 0, 'SIMPLE', 2, $3) RETURNING id_deuda`,
      [await c.proveedor(), monto, fecha],
    );
    return { id_deuda };
  };

  it('una deuda ya revisada como parte de la apertura no se puede detallar otra vez', async () => {
    const [{ queda }] = await c.e.sql(
      `SELECT sum(a.haber - a.debe)::float8 AS queda FROM contabilidad.v_apertura_vigente a JOIN contabilidad.cuenta c USING (id_cuenta) WHERE c.codigo = $1`,
      [CUENTA.PROVEEDORES],
    );
    const { id_deuda } = await deudaAnterior(queda, '2025-12-01');
    await c.hecho('sin-asiento', {
      registros: [{ origen: 'DEUDA', id_origen: id_deuda }],
      decision: 'YA_REGISTRADO',
      tipo: 'PROVEEDOR',
      nota: 'Está en la apertura',
    });
    expect(
      await c.fallo('deuda', {
        motivo: 'SALDO_APERTURA',
        tipo: 'PROVEEDOR',
        id_proveedor: await c.proveedor(),
        monto: '1',
        fecha_inicio: '2025-12-01',
        plazo_meses: 3,
      }),
    ).toEqual([422, 'NO_ESTA_EN_APERTURA', 'monto']);
  });
});

it('una migración posterior que redefine la caja no pierde lo que salió de ella', async () => {
  const [{ definicion }] = await c.e.sql(
    `SELECT rtrim(pg_get_viewdef('contabilidad.v_movimiento_caja_cobros'::regclass), ';') AS definicion`,
  );
  await c.e.sql(
    `CREATE OR REPLACE VIEW contabilidad.v_movimiento_caja AS SELECT v.*, 7::bigint AS otra FROM (${definicion}) v`,
  );
  await c.e.sql(`DELETE FROM infraestructura.schema_migrations WHERE filename LIKE '094%'`);
  const { status, stderr } = spawnSync('node', ['scripts/migrate-prod.js'], {
    cwd: path.resolve(__dirname, '../..'),
    env: process.env,
    encoding: 'utf8',
  });
  expect([status, stderr]).toEqual([0, '']);
  const [{ vista, otra }] = await c.e.sql(
    `SELECT pg_get_viewdef('contabilidad.v_movimiento_caja'::regclass) AS vista,
            EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'contabilidad.v_movimiento_caja'::regclass AND attname = 'otra') AS otra`,
  );
  expect([/caja_salida/.test(vista), otra]).toEqual([true, true]);
});

it('la cuenta que el contador cambia deja de estar por confirmar', async () => {
  const [fila] = await c.e.sql(
    `SELECT * FROM contabilidad.configuracion_cuenta_operativa WHERE codigo = 'GASTO_COMPRA_LIMPIEZA'`,
  );
  expect(fila.por_confirmar).toBe(true);
  const ruta = `contabilidad/configuracion-cuenta-operativa/${fila.id_configuracion_cuenta}`;
  const cambiar = (cuerpo: Fila, rol = 'CONTADOR') => c.e.llamar('patch', ruta, cuerpo, { usuario: c.usuarios[rol] });
  expect((await cambiar({ id_cuenta: await cuentaPorCodigo(c.e, '5.3.001') }, 'ADMINISTRACION')).status).toBe(403);
  expect((await cambiar({ id_cuenta: await cuentaPorCodigo(c.e, '5.3.001') })).status).toBe(200);
  const marca = async () =>
    (
      await c.e.sql(
        'SELECT por_confirmar FROM contabilidad.configuracion_cuenta_operativa WHERE id_configuracion_cuenta = $1',
        [fila.id_configuracion_cuenta],
      )
    )[0].por_confirmar;
  expect(await marca()).toBe(false);
  // Confirmarla sin cambiarla también vale.
  await c.e.sql(
    'UPDATE contabilidad.configuracion_cuenta_operativa SET por_confirmar = true WHERE id_configuracion_cuenta = $1',
    [fila.id_configuracion_cuenta],
  );
  expect((await cambiar({ id_cuenta: await cuentaPorCodigo(c.e, '5.3.001'), por_confirmar: false })).status).toBe(200);
  expect(await marca()).toBe(false);
});

it('todos los roles que registraban compras siguen pudiendo; los demás, no', async () => {
  for (const { codigo, permisos } of ROLES) {
    c.usuarios[codigo] ??= await crearUsuario(c.e, [codigo]);
    const compra = {
      destino: 'USO',
      detalle: 'Detergente',
      clasificacion: 'GASTO_COMPRA_LIMPIEZA',
      costo_total: '5',
      efectivo: '5',
      es_otra: true,
    };
    const { status } = await c.enviar('compra', compra, codigo);
    expect([codigo, status]).toEqual([codigo, permisos.includes('INVENTARIO.BIEN_LOTE.CREATE') ? 201 : 403]);
    // Sin asiento, solo quien ya podía crear el registro y además lleva los libros.
    const id_bien = await c.producto();
    const lote = await c.e.llamar(
      'post',
      'inventario/bien-lote',
      { id_bien, lote_codigo: unico('L'), fecha_compra: HOY, cantidad_compra: 1, costo_compra_unitario: 0 },
      { usuario: c.usuarios[codigo] },
    );
    const puede = ['INVENTARIO.BIEN_LOTE.CREATE', 'CONTABILIDAD.TRANSACCION.CON_MOVIMIENTOS'].every((permiso) =>
      permisos.includes(permiso),
    );
    expect([codigo, lote.status]).toEqual([codigo, puede ? 201 : 403]);
  }
});

it('la pantalla anterior, abierta durante el despliegue, dice qué hacer y no deja nada a medias', async () => {
  const id_proveedor = await c.proveedor();
  const nombre = unico('Lápiz');
  const { id_deuda } = await c.hecho('deuda', {
    motivo: 'PRESTAMO',
    medio: 'BANCO',
    id_proveedor,
    monto: '100',
    plazo_meses: 3,
  });
  const comoAntes: Array<[ruta: string, cuerpo: Fila, rol: string]> = [
    [
      'compra',
      {
        producto: { nombre, se_vende: true, precio: '5' },
        cantidad: 3,
        costo_total: '9',
        fecha_compra: HOY,
        es_otra: false,
        proveedor: { nombre },
      },
      'ADMINISTRACION',
    ],
    [
      'deuda',
      { id_proveedor, monto: '70', fecha_inicio: HOY, plazo_meses: 3, tasa_anual: '0', es_otra: false },
      'CONTADOR',
    ],
    [`deuda/${id_deuda}/cuota`, { capital: '10', fecha_pago: HOY, cuotas_vistas: 0 }, 'CONTADOR'],
  ];
  for (const [ruta, cuerpo, rol] of comoAntes) {
    const { status, body } = await c.enviar(ruta, cuerpo, rol);
    expect([ruta, status, body.message]).toEqual([
      ruta,
      400,
      expect.stringContaining('No se guardó nada: vuelve a cargar'),
    ]);
  }
  const [quedo] = await c.e.sql(
    `SELECT (SELECT count(*) FROM inventario.bien WHERE nombre = $1)::int + (SELECT count(*) FROM persona.proveedor WHERE nombre_proveedor = $1)::int
            + (SELECT count(*) FROM deuda.pago WHERE id_deuda = $2)::int + (SELECT count(*) FROM deuda.deuda WHERE monto_inicial = 70)::int AS n`,
    [nombre, id_deuda],
  );
  expect(quedo.n).toBe(0);
});

it('dos cajeros: lo que sale de una caja no toca la otra, tampoco si ya estaba cerrada', async () => {
  const [ana, luis] = [await crearUsuario(c.e, ['CAJERO']), await crearUsuario(c.e, ['CAJERO'])];
  const id_bien = await c.producto();
  await c.comprar({ id_bien, cantidad: 50 });
  for (const cajero of [ana, luis]) await c.vender(id_bien, 5, cajero);
  const cerrar = async (usuario: number, efectivo_contado: number) =>
    (await c.e.llamar('post', 'caja/cierres', { efectivo_contado }, { usuario, clave: unico('cierre-de-caja-prueba') }))
      .body.data;
  const pagar = (id_cajero: number, efectivo: string) =>
    c.comprar({
      destino: 'USO',
      clasificacion: 'GASTO_COMPRA_LIMPIEZA',
      detalle: 'Escoba',
      costo_total: efectivo,
      efectivo,
      caja: { id_cajero, id_tienda: c.tienda },
    });
  expect((await pagar(ana, '10')).caja_cerrada).toBe(false);
  expect(await cerrar(luis, 60)).toMatchObject({ diferencia: '0.00', efectivo_salidas: '0.00' });
  expect(await cerrar(ana, 50)).toMatchObject({ diferencia: '0.00', efectivo_salidas: '-10.00' });
  const despues = await pagar(ana, '7');
  expect(despues.caja_cerrada).toBe(true);
  const posteriores = async () =>
    await c.e.sql(
      `SELECT cajero::int, sum(efectivo)::float8 AS efectivo FROM contabilidad.v_movimiento_caja WHERE posterior AND cajero IN ($1, $2) GROUP BY 1`,
      [ana, luis],
    );
  expect(await posteriores()).toEqual([{ cajero: ana, efectivo: -7 }]);
  await c.anular('COMPRA', despues.id_compra);
  expect(await posteriores()).toEqual([{ cajero: ana, efectivo: 0 }]);
});

it('un mes cerrado no cambia: lo que se compró en él se anula hoy', async () => {
  const id_bien = await c.producto();
  const compra = await c.comprar({ id_bien, fecha_compra: '2026-07-10' });
  await c.cerrarMes(7);
  const anular = (cuerpo: Fila) =>
    c.enviar(`documentos/COMPRA/${compra.id_compra}/anular`, { motivo: 'Se registró mal', ...cuerpo });
  expect((await anular({ fecha: '2026-07-11' })).body.error.code).toBe('PERIODO_CERRADO');
  expect((await anular({})).status).toBe(201);
  const [{ fecha }] = await c.e.sql(
    'SELECT t.fecha_transaccion::text AS fecha FROM contabilidad.compra c JOIN contabilidad.transaccion t ON t.id_transaccion = c.id_transaccion_anulacion WHERE c.id_compra = $1',
    [compra.id_compra],
  );
  expect([fecha, await c.hay(id_bien)]).toEqual([HOY, [0, 0]]);
});
