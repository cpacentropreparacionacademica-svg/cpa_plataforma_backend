import { Entorno } from './entorno';

/**
 * Lo que debe cumplirse SIEMPRE, pase lo que pase con ventas, anulaciones y pagos. Cada
 * consulta devuelve las filas que incumplen la regla; ninguna debe devolver algo.
 */
const REGLAS: Record<string, string> = {
  'cada asiento cuadra y tiene movimientos': `
    SELECT id_transaccion, total_debe, total_haber, lineas FROM contabilidad.v_asiento_integridad
     WHERE NOT balanceado OR lineas = 0`,
  'el mayor suma lo mismo que los asientos': `
    SELECT * FROM (SELECT (SELECT sum(debe) FROM contabilidad.v_movimiento_contable) AS mayor_debe,
                          (SELECT sum(haber) FROM contabilidad.v_movimiento_contable) AS mayor_haber,
                          (SELECT sum(debe) FROM contabilidad.transaccion_movimiento_cuenta) AS diario) s
     WHERE mayor_debe IS DISTINCT FROM mayor_haber OR mayor_debe IS DISTINCT FROM diario`,
  'la venta suma lo mismo que sus líneas y que sus formas de pago': `
    SELECT v.id_transaccion, v.monto_total, sum(d.monto_total) AS lineas
      FROM contabilidad.transaccion_venta v JOIN contabilidad.transaccion_detalle_venta d USING (id_transaccion)
     GROUP BY v.id_transaccion
    HAVING v.monto_total <> sum(d.monto_total)
        OR v.monto_total <> v.monto_efectivo + v.monto_qr + v.monto_cxc + v.monto_paquete`,
  'el ingreso contabilizado es el total de la venta': `
    SELECT v.id_transaccion, v.monto_total, sum(m.saldo_natural) AS ingreso
      FROM contabilidad.transaccion_venta v
      JOIN contabilidad.v_movimiento_contable m ON m.id_transaccion = v.id_transaccion AND m.sub_tipo = 'INGRESO'
     GROUP BY v.id_transaccion HAVING v.monto_total <> sum(m.saldo_natural)`,
  'las existencias en libros se mueven igual que el inventario': `
    SELECT * FROM (
      SELECT t.id_transaccion,
             COALESCE((SELECT sum(m.debe - m.haber) FROM contabilidad.v_movimiento_contable m
                        WHERE m.id_transaccion = t.id_transaccion AND m.codigo_cuenta LIKE '1.1.08.%'), 0) AS libros,
             (SELECT sum(i.costo_total * inventario.fn_signo_movimiento(i.tipo_movimiento, i.id_espacio_entrada,
                       i.id_espacio_salida, i.estado_registro))
                FROM inventario.movimiento_detalle i WHERE i.id_transaccion = t.id_transaccion) AS inventario
        FROM contabilidad.transaccion t) s
     WHERE inventario IS NOT NULL AND libros <> inventario`,
  'ningún producto tiene existencias negativas': `
    SELECT id_bien, cantidad_disponible FROM inventario.v_stock_bien WHERE cantidad_disponible < 0`,
  'sin existencias no queda valor, y con existencias el valor no es negativo': `
    SELECT id_bien, metodo_valuacion, cantidad_disponible, valor_total FROM inventario.v_stock_bien
     WHERE (cantidad_disponible = 0 AND valor_total <> 0) OR valor_total < 0`,
  'lo que debe cada alumno es la suma de sus ventas vigentes por cobrar': `
    SELECT c.codigo, saldo.valor, COALESCE(v.valor, 0) AS ventas
      FROM contabilidad.cuenta c
      JOIN contabilidad.cuenta_asignacion a ON a.id_cuenta = c.id_cuenta AND a.entidad_tipo = 'ESTUDIANTE_CXC'
      CROSS JOIN LATERAL (SELECT COALESCE(sum(debe - haber), 0) AS valor
                            FROM contabilidad.v_movimiento_contable m WHERE m.id_cuenta = c.id_cuenta
                             AND COALESCE(m.id_transaccion_revertida, m.id_transaccion) IN (SELECT id_transaccion FROM contabilidad.transaccion_venta)) saldo
      LEFT JOIN LATERAL (SELECT sum(monto_cxc) AS valor FROM contabilidad.transaccion_venta
                          WHERE id_cliente = a.id_persona_estudiante AND estado_documento = 'CONTABILIZADO') v ON true
     WHERE saldo.valor <> COALESCE(v.valor, 0)`,
  'los auxiliares de alumnos y tutores suman lo mismo que el mayor': `
    SELECT entidad_tipo, codigo, mayor, auxiliar, diferencia FROM contabilidad.v_cuadre_auxiliares
     WHERE diferencia <> 0 AND entidad_tipo <> 'SIN_TITULAR'`,
  'ningún documento de cobro contradice a otro': 'SELECT * FROM contabilidad.v_incidencias_cobros',
};

/** `{ regla: filas que la incumplen }`; vacío cuando todo cuadra. */
export async function descuadres(entorno: Entorno): Promise<Record<string, unknown[]>> {
  const encontrados: Record<string, unknown[]> = {};
  for (const [regla, consulta] of Object.entries(REGLAS)) {
    const filas = await entorno.sql(consulta);
    if (filas.length > 0) encontrados[regla] = filas.slice(0, 5);
  }
  return encontrados;
}
