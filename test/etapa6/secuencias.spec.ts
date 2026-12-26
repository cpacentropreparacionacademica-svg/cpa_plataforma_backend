import { randomUUID } from 'crypto';
import { descuadres } from '../etapa1/cuadre';
import type { Response } from 'supertest';
import { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { abrirCentro, Centro, CUENTA } from './centro';

jest.setTimeout(600000);
let c: Centro;
beforeAll(async () => {
  c = await abrirCentro('secuencias');
});
afterAll(() => c?.e.cerrar());

/** Azar repetible: con la misma semilla, la misma secuencia. */
const azarDe = (semilla: number) => () => {
  semilla = (semilla + 0x6d2b79f5) | 0;
  let t = Math.imul(semilla ^ (semilla >>> 15), 1 | semilla);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const bs = (centavos: number) => (centavos / 100).toFixed(2);

/** Las reglas, escritas aquí sin usar las vistas ni los servicios que se están probando. */
const REGLAS: Record<string, string> = {
  'lo que se debe por compras y deudas es la cuenta de proveedores': `
    SELECT * FROM (SELECT
      (SELECT sum(m.haber - m.debe) FROM contabilidad.transaccion_movimiento_cuenta m JOIN contabilidad.cuenta c USING (id_cuenta)
        WHERE c.codigo = '2.1.02.001') - 455 AS mayor,
      COALESCE((SELECT sum(por_pagar) FROM contabilidad.compra WHERE estado = 'VIGENTE'), 0)
        - COALESCE((SELECT sum(importe) FROM contabilidad.pago_proveedor WHERE estado = 'VIGENTE'), 0)
        + COALESCE((SELECT sum(monto_inicial) FROM deuda.deuda WHERE motivo = 'COMPRA_CREDITO' AND estado = 'VIGENTE'), 0)
        - COALESCE((SELECT sum(p.capital_amortizado) FROM deuda.pago p JOIN deuda.deuda d USING (id_deuda)
                     WHERE d.motivo = 'COMPRA_CREDITO' AND p.estado = 'VIGENTE'), 0) AS debido) x WHERE mayor <> debido`,
  'los préstamos menos lo pagado son sus dos cuentas': `
    SELECT * FROM (SELECT
      (SELECT sum(m.haber - m.debe) FROM contabilidad.transaccion_movimiento_cuenta m JOIN contabilidad.cuenta c USING (id_cuenta)
        WHERE c.codigo IN ('2.2.01.001', '2.2.01.002')) - 41125.48 AS mayor,
      COALESCE((SELECT sum(monto_inicial) FROM deuda.deuda WHERE motivo = 'PRESTAMO' AND estado = 'VIGENTE'), 0)
        - COALESCE((SELECT sum(p.capital_amortizado) FROM deuda.pago p JOIN deuda.deuda d USING (id_deuda)
                     WHERE d.motivo = 'PRESTAMO' AND p.estado = 'VIGENTE'), 0) AS debido) x WHERE mayor <> debido`,
  'existencias en el mayor igual a lo comprado, menos lo vendido, más lo corregido': `
    SELECT * FROM (SELECT
      (SELECT COALESCE(sum(m.debe - m.haber), 0) FROM contabilidad.transaccion_movimiento_cuenta m JOIN contabilidad.cuenta c USING (id_cuenta)
        WHERE c.codigo = '1.1.08.001') AS mayor,
      (SELECT sum(valor_total) FROM inventario.v_stock_bien) AS inventario,
      COALESCE((SELECT sum(total) FROM contabilidad.compra WHERE destino = 'VENTA' AND estado = 'VIGENTE'), 0)
        + COALESCE((SELECT sum(importe) FROM contabilidad.ajuste_existencias WHERE estado = 'VIGENTE'), 0)
        - COALESCE((SELECT sum(m.costo_total) FROM inventario.movimiento_detalle m JOIN contabilidad.transaccion_venta v USING (id_transaccion)
                     WHERE m.tipo_movimiento = 'VENTA' AND v.estado_documento = 'CONTABILIZADO'), 0) AS documentos) x
     WHERE mayor <> inventario OR mayor <> documentos`,
  'nadie pagó más de lo que debía': `
    SELECT c.id_compra::text FROM contabilidad.compra c JOIN contabilidad.pago_proveedor_compra a USING (id_compra)
      JOIN contabilidad.pago_proveedor p ON p.id_pago_proveedor = a.id_pago_proveedor AND p.estado = 'VIGENTE'
     GROUP BY c.id_compra HAVING sum(a.importe) > max(c.por_pagar) OR max(c.estado) = 'ANULADO'
    UNION ALL
    SELECT d.id_deuda::text FROM deuda.deuda d JOIN deuda.pago p ON p.id_deuda = d.id_deuda AND p.estado = 'VIGENTE'
     GROUP BY d.id_deuda HAVING sum(p.capital_amortizado) > max(d.monto_inicial) OR max(d.estado) = 'ANULADO'`,
  'un pago vale lo que cubre': `
    SELECT p.numero FROM contabilidad.pago_proveedor p JOIN contabilidad.pago_proveedor_compra a USING (id_pago_proveedor)
     GROUP BY p.numero, p.importe HAVING sum(a.importe) <> p.importe`,
  'un documento anulado no deja nada en ninguna cuenta': `
    SELECT x.t, m.id_cuenta FROM (
      SELECT id_transaccion AS t, id_transaccion_anulacion AS r FROM contabilidad.compra WHERE estado = 'ANULADO'
      UNION ALL SELECT id_transaccion, id_transaccion_anulacion FROM contabilidad.pago_proveedor WHERE estado = 'ANULADO'
      UNION ALL SELECT id_transaccion, id_transaccion_anulacion FROM contabilidad.ajuste_existencias WHERE estado = 'ANULADO'
      UNION ALL SELECT id_transaccion, id_transaccion_anulacion FROM deuda.deuda WHERE estado = 'ANULADO'
      UNION ALL SELECT id_transaccion, id_transaccion_anulacion FROM deuda.pago WHERE estado = 'ANULADO') x
      JOIN contabilidad.transaccion_movimiento_cuenta m ON m.id_transaccion IN (x.t, x.r)
     GROUP BY 1, 2 HAVING sum(m.debe - m.haber) <> 0`,
  'lo que entra y sale de las cajas es lo vendido menos lo pagado con ellas': `
    SELECT * FROM (SELECT (SELECT COALESCE(sum(efectivo), 0) FROM contabilidad.v_movimiento_caja) AS cajas,
      COALESCE((SELECT sum(monto_efectivo) FROM contabilidad.transaccion_venta WHERE estado_documento = 'CONTABILIZADO'), 0)
      - COALESCE((SELECT sum(s.importe) FROM contabilidad.caja_salida s WHERE NOT EXISTS (
          SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = s.id_transaccion)), 0) AS documentos) x
     WHERE cajas <> documentos`,
};

async function comprobar(paso: string): Promise<void> {
  const fallas: Fila = { ...(await descuadres(c.e)) };
  for (const [regla, sql] of Object.entries(REGLAS)) {
    const filas = await c.e.sql(sql);
    if (filas.length) fallas[regla] = filas.slice(0, 3);
  }
  for (const cuenta of (await c.cuadre()).cuentas)
    if (cuenta.diferencia || cuenta.sin_explicar) fallas.reporte = cuenta;
  if (Object.keys(fallas).length) throw new Error(`${paso}: ${JSON.stringify(fallas)}`);
}

const SEMILLAS = (process.env.SEMILLAS ?? '11,42,90').split(',').map(Number);
const PASOS = Number(process.env.PASOS ?? 70);

it.each(SEMILLAS)(
  'comprar, vender, contar, deber, pagar y anular en cualquier orden cuadra al centavo (%i)',
  async (semilla) => {
    const azar = azarDe(semilla);
    const entre = (a: number, b: number) => a + Math.floor(azar() * (b - a + 1));
    const uno = <T>(lista: T[]): T => lista[entre(0, lista.length - 1)];
    const productos = [
      await c.producto(),
      await c.producto({ metodo_valuacion: 'PEPS' }),
      await c.producto({ metodo_valuacion: 'UEPS' }),
      await c.producto({ controla_inventario_loteable: false, controla_inventario_no_loteable: true }),
    ];
    const insumo = await c.producto({ es_producto_tienda: false });
    const proveedores = [await c.proveedor(), await c.proveedor()];
    const hechos: Array<[tipo: string, id: unknown]> = [];
    const deudas: string[] = [];
    const cuenta: Record<string, number> = {};
    const anotar = (que: string, status: number) =>
      (cuenta[`${que} ${status}`] = (cuenta[`${que} ${status}`] ?? 0) + 1);
    const enviar = async (que: string, ruta: string, cuerpo: Fila, rol?: string): Promise<Fila | null> => {
      const { status, body } = await c.enviar(ruta, cuerpo, rol);
      anotar(que, status);
      if (status >= 500) throw new Error(`${que}: ${JSON.stringify(body)}`);
      return status === 201 ? body.data : null;
    };
    const vender = async (id_bien: number, cantidad: number) => {
      const total = cantidad * 7;
      const { status, body } = await c.e.llamar(
        'post',
        'contabilidad/venta-producto/registrar',
        { monto_efectivo: total, monto_qr: 0, id_tienda: c.tienda, items: [{ id_bien, cantidad, precio_unitario: 7 }] },
        { usuario: c.usuarios.CAJERO, clave: randomUUID() },
      );
      anotar('venta', status);
      if (status >= 500) throw new Error(JSON.stringify(body));
      if (status === 201) hechos.push(['VENTA', body.data.transaccion.id_transaccion]);
    };

    for (let paso = 0; paso < PASOS; paso += 1) {
      const que = uno([
        'compra',
        'compra',
        'compra',
        'gasto',
        'venta',
        'venta',
        'venta',
        'conteo',
        'pago',
        'deuda',
        'cuota',
        'cuota',
        'anular',
        'anular',
        'anular',
      ]);
      const caja =
        hechos.some(([tipo]) => tipo === 'VENTA') && azar() < 0.5
          ? { id_cajero: c.usuarios.CAJERO, id_tienda: c.tienda }
          : undefined;
      if (que === 'compra' || que === 'gasto') {
        const total = entre(1, 9999);
        const efectivo = uno([0, total, entre(0, total)]);
        const banco = uno([0, total - efectivo, entre(0, total - efectivo)]);
        const destino =
          que === 'compra'
            ? { destino: 'VENTA', id_bien: uno(productos) }
            : uno<Fila>([
                { destino: 'USO', id_bien: insumo, clasificacion: 'GASTO_COMPRA_LIMPIEZA' },
                { destino: 'ACTIVO', detalle: 'Mesa', clasificacion: 'ACTIVO_COMPRA_MESAS' },
              ]);
        const compra = await enviar(
          que,
          'compra',
          {
            ...destino,
            cantidad: entre(1, 13),
            costo_total: bs(total),
            efectivo: bs(efectivo),
            banco: bs(banco),
            por_pagar: bs(total - efectivo - banco),
            id_proveedor: uno(proveedores),
            caja: efectivo ? caja : undefined,
            es_otra: true,
          },
          'ADMINISTRACION',
        );
        if (compra) hechos.push(['COMPRA', compra.id_compra]);
      } else if (que === 'venta') await vender(uno(productos), entre(1, 6));
      else if (que === 'conteo') {
        const ajuste = await enviar(
          que,
          'ajuste-existencias',
          { id_bien: uno([...productos, insumo]), contadas: entre(0, 20), motivo: 'Conteo' },
          'ADMINISTRACION',
        );
        if (ajuste) hechos.push(['AJUSTE', ajuste.id_ajuste]);
      } else if (que === 'pago') {
        const pago = await enviar(que, `proveedor/${uno(proveedores)}/pago`, {
          importe: bs(entre(1, 6000)),
          medio: 'EFECTIVO',
          caja,
        });
        if (pago) hechos.push(['PAGO_PROVEEDOR', pago.id_pago_proveedor]);
      } else if (que === 'deuda') {
        const motivo = uno<Fila>([
          { motivo: 'PRESTAMO', medio: 'BANCO' },
          { motivo: 'COMPRA_CREDITO', clasificacion: 'GASTO_COMPRA_VARIOS' },
        ]);
        const deuda = await enviar(que, 'deuda', {
          ...motivo,
          id_proveedor: uno(proveedores),
          monto: bs(entre(1, 20000)),
          plazo_meses: 7,
          es_otra: true,
        });
        if (deuda) {
          deudas.push(deuda.id_deuda);
          hechos.push(['DEUDA', deuda.id_deuda]);
        }
      } else if (que === 'cuota' && deudas.length) {
        const pago = await enviar(que, `deuda/${uno(deudas)}/cuota`, {
          capital: bs(entre(0, 9000)),
          interes: bs(entre(0, 500)),
          seguro: bs(entre(0, 99)),
          otros: bs(entre(0, 99)),
          medio: uno(['BANCO', 'EFECTIVO']),
        });
        if (pago) hechos.push(['CUOTA', pago.id_pago]);
      } else if (que === 'anular' && hechos.length) {
        const [tipo, id] = uno(hechos);
        const { status, body } =
          tipo === 'VENTA'
            ? await c.e.llamar(
                'post',
                `contabilidad/venta/${id}/anular`,
                { motivo: 'Devuelve' },
                { usuario: c.usuarios.CONTADOR, clave: randomUUID() },
              )
            : await c.anular(tipo, id);
        anotar(`anular ${tipo}`, status);
        if (status >= 500) throw new Error(JSON.stringify(body));
      }
      await comprobar(`paso ${paso} (${que})`);
    }
    if (process.env.SEMILLAS) console.log(semilla, JSON.stringify(cuenta));

    // Al revés de como se hizo, todo se puede deshacer: no queda ni mercadería, ni deuda, ni un centavo.
    for (const [tipo, id] of hechos.reverse()) {
      if (tipo === 'VENTA')
        await c.e.llamar(
          'post',
          `contabilidad/venta/${id}/anular`,
          { motivo: 'Devuelve' },
          { usuario: c.usuarios.CONTADOR, clave: randomUUID() },
        );
      else await c.anular(tipo, id);
    }
    await comprobar('todo anulado');
    for (const codigo of [CUENTA.EXISTENCIAS, CUENTA.VARIOS, CUENTA.INTERESES, CUENTA.SOBRANTE])
      expect([codigo, await c.saldo(codigo)]).toEqual([codigo, 0]);
    for (const id of [...productos, insumo]) expect(await c.hay(id)).toEqual([0, 0]);
  },
);

it('todo a la vez, con envíos repetidos y dos cajeros: ni un error interno ni un centavo de diferencia', async () => {
  const azar = azarDe(Number(process.env.SEMILLA_A_LA_VEZ ?? 7));
  const entre = (a: number, b: number) => a + Math.floor(azar() * (b - a + 1));
  const uno = <T>(lista: T[]): T => lista[entre(0, lista.length - 1)];
  const productos = [await c.producto(), await c.producto({ metodo_valuacion: 'PEPS' })];
  const proveedor = await c.proveedor();
  const cajeros = [c.usuarios.CAJERO, await crearUsuario(c.e, ['CAJERO'])];
  const comprar = (cambios: Fila = {}) =>
    c.comprar({
      id_bien: uno(productos),
      cantidad: 7,
      costo_total: '33.33',
      efectivo: null,
      por_pagar: '33.33',
      id_proveedor: proveedor,
      ...cambios,
    });
  const compras: unknown[] = [];
  for (let i = 0; i < 6; i += 1) compras.push((await comprar({ id_bien: productos[i % 2] })).id_compra);
  const ventas = [];
  for (const cajero of cajeros) for (const id of productos) ventas.push(await c.vender(id, 1, cajero, 7));
  const { id_deuda } = await c.hecho('deuda', {
    motivo: 'PRESTAMO',
    medio: 'BANCO',
    id_proveedor: proveedor,
    monto: '100',
    plazo_meses: 3,
  });

  for (let ronda = 0; ronda < Number(process.env.RONDAS ?? 4); ronda += 1) {
    const caja = { id_cajero: uno(cajeros), id_tienda: c.tienda };
    const pedidos: Array<() => PromiseLike<Response>> = [];
    const pedir = (ruta: string, cuerpo: Fila, rol?: string) => {
      const clave = randomUUID();
      pedidos.push(
        () => c.enviar(ruta, cuerpo, rol, clave),
        () => c.enviar(ruta, cuerpo, rol, clave),
      );
    };
    for (const id of productos) {
      pedir(
        'compra',
        { destino: 'VENTA', id_bien: id, cantidad: 3, costo_total: '10', efectivo: '10', caja, es_otra: true },
        'ADMINISTRACION',
      );
      pedir('ajuste-existencias', { id_bien: id, contadas: entre(5, 30), motivo: 'Conteo' }, 'ADMINISTRACION');
      for (const cajero of cajeros)
        pedidos.push(() =>
          c.e.llamar(
            'post',
            'contabilidad/venta-producto/registrar',
            {
              monto_efectivo: 14,
              monto_qr: 0,
              id_tienda: c.tienda,
              items: productos.map((id_bien) => ({ id_bien, cantidad: 1, precio_unitario: 7 })),
            },
            { usuario: cajero, clave: randomUUID() },
          ),
        );
    }
    pedir(`proveedor/${proveedor}/pago`, { importe: '40', medio: 'EFECTIVO', caja });
    pedir(`deuda/${id_deuda}/cuota`, { capital: '60', interes: '1.01', medio: 'EFECTIVO', caja });
    pedir(`documentos/COMPRA/${uno(compras)}/anular`, { motivo: 'Se registró mal' });
    const venta = uno(ventas);
    pedidos.push(() =>
      c.e.llamar(
        'post',
        `contabilidad/venta/${venta}/anular`,
        { motivo: 'Devuelve' },
        { usuario: c.usuarios.CONTADOR, clave: randomUUID() },
      ),
    );
    const respuestas = await Promise.all(pedidos.map((pedido) => pedido()));
    expect(respuestas.filter(({ status }) => status >= 500).map(({ body }) => body)).toEqual([]);
    await comprobar(`ronda ${ronda}`);
  }
  for (const cajero of cajeros) {
    const { cajas } = await c.e.ok('get', 'caja/cierres/dia', undefined, { usuario: cajero });
    const { status } = await c.e.llamar(
      'post',
      'caja/cierres',
      { efectivo_contado: 0, motivo_diferencia: 'Se depositó todo' },
      { usuario: cajero, clave: randomUUID() },
    );
    expect([cajas.length, status]).toEqual([1, 201]);
  }
  await comprobar('cajas cerradas');
});
