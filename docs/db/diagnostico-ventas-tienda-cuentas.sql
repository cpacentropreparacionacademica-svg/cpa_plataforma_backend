-- Diagnóstico de ventas de tienda contabilizadas en cuentas ajenas, y de datos anteriores
-- a los controles de las migraciones 035 a 041.
--
-- SOLO LECTURA: no cambia nada. Se ejecuta después de migrar:
--   psql "$DATABASE_URL" -f docs/db/diagnostico-ventas-tienda-cuentas.sql
--
-- La consulta 2 es la PROPUESTA de asiento de reclasificación. La revisa y la registra el
-- contador desde Libro Diario; el sistema no la aplica por su cuenta.

BEGIN TRANSACTION READ ONLY;

-- 1. Cada venta de tienda (y su reversión, si la tuvo) que movió una cuenta ajena.
WITH cuentas AS (
  SELECT id_cuenta, codigo, nombre_cuenta FROM contabilidad.cuenta
   WHERE (codigo = '4.1.05.001' AND nombre_cuenta ILIKE '%capacitaci_n%')
      OR (codigo = '5.7.001' AND nombre_cuenta ILIKE '%hosting%')
), ventas AS (
  SELECT DISTINCT id_transaccion FROM contabilidad.transaccion_detalle_venta WHERE id_producto_tienda IS NOT NULL
)
SELECT '1. venta en cuenta ajena' AS consulta, t.id_transaccion, t.fecha_transaccion,
       t.id_transaccion_revertida, c.codigo, c.nombre_cuenta, m.debe, m.haber
  FROM contabilidad.transaccion t
  JOIN contabilidad.transaccion_movimiento_cuenta m USING (id_transaccion)
  JOIN cuentas c USING (id_cuenta)
 WHERE t.id_transaccion IN (SELECT id_transaccion FROM ventas)
    OR t.id_transaccion_revertida IN (SELECT id_transaccion FROM ventas)
 ORDER BY t.fecha_transaccion, t.id_transaccion;

-- 2. PROPUESTA de reclasificación: un asiento por mes, ya neto de reversiones.
--    Ingreso:  debe 4.1.05.001  /  haber la cuenta de ingresos de tienda.
--    Costo:    debe la cuenta de costo de tienda  /  haber 5.7.001.
--    Si el mes está cerrado, el contador decide: reabrirlo o registrar el asiento en el mes
--    abierto.
--    Conviene completar antes las ventas de la consulta 4 y anular las que haga falta: anular
--    una venta antigua DESPUÉS de reclasificar devuelve el importe a la cuenta original.
WITH ajenas AS (
  SELECT id_cuenta, codigo, CASE codigo WHEN '4.1.05.001' THEN 'INGRESO_VENTA_PRODUCTO_TIENDA'
                                        ELSE 'COSTO_VENTA_PRODUCTO_TIENDA' END AS configuracion
    FROM contabilidad.cuenta
   WHERE (codigo = '4.1.05.001' AND nombre_cuenta ILIKE '%capacitaci_n%')
      OR (codigo = '5.7.001' AND nombre_cuenta ILIKE '%hosting%')
), ventas AS (
  SELECT DISTINCT id_transaccion FROM contabilidad.transaccion_detalle_venta WHERE id_producto_tienda IS NOT NULL
), neto AS (
  SELECT date_trunc('month', t.fecha_transaccion)::date AS mes, a.id_cuenta, a.codigo, a.configuracion,
         SUM(m.debe - m.haber) AS saldo
    FROM contabilidad.transaccion t
    JOIN contabilidad.transaccion_movimiento_cuenta m USING (id_transaccion)
    JOIN ajenas a USING (id_cuenta)
   WHERE t.id_transaccion IN (SELECT id_transaccion FROM ventas)
      OR t.id_transaccion_revertida IN (SELECT id_transaccion FROM ventas)
   GROUP BY 1, 2, 3, 4
), lineas AS (
  SELECT n.mes, n.configuracion, 1 AS linea, n.id_cuenta, -n.saldo AS importe FROM neto n
  UNION ALL
  SELECT n.mes, n.configuracion, 2, cfg.id_cuenta, n.saldo
    FROM neto n JOIN contabilidad.configuracion_cuenta_operativa cfg ON cfg.codigo = n.configuracion
)
SELECT '2. propuesta de asiento' AS consulta, to_char(l.mes, 'YYYY-MM') AS mes,
       COALESCE(p.estado, 'SIN PERIODO') AS estado_periodo, l.id_cuenta, c.codigo, c.nombre_cuenta,
       GREATEST(l.importe, 0) AS debe, GREATEST(-l.importe, 0) AS haber,
       'Reclasificación de ventas de tienda ' || to_char(l.mes, 'YYYY-MM') AS glosa
  FROM lineas l
  JOIN contabilidad.cuenta c USING (id_cuenta)
  LEFT JOIN contabilidad.periodo_contable p ON l.mes BETWEEN p.fecha_inicio AND p.fecha_fin
 WHERE l.importe <> 0
 ORDER BY l.mes, l.configuracion DESC, l.importe DESC;

-- 3. Productos con cuenta propia que apunta a una cuenta ajena: se corrigen en su ficha,
--    porque la cuenta del producto manda sobre la configuración general.
SELECT '3. producto con cuenta ajena' AS consulta, b.id_bien, b.sku, b.nombre,
       i.codigo AS cuenta_ingreso, k.codigo AS cuenta_costo
  FROM inventario.bien b
  LEFT JOIN contabilidad.cuenta i ON i.id_cuenta = b.id_cuenta_ingreso
  LEFT JOIN contabilidad.cuenta k ON k.id_cuenta = b.id_cuenta_costo_venta
 WHERE (i.codigo = '4.1.05.001' AND i.nombre_cuenta ILIKE '%capacitaci_n%')
    OR (k.codigo = '5.7.001' AND k.nombre_cuenta ILIKE '%hosting%')
 ORDER BY b.id_bien;

-- 4. Ventas con el asiento revertido que siguen vigentes: no se devolvió el inventario ni
--    se anuló la clase. Se completan con POST /api/contabilidad/venta/:id/anular.
SELECT '4. venta revertida sin anular' AS consulta, v.id_transaccion, v.fecha_venta, v.monto_total,
       r.id_transaccion AS id_reversion
  FROM contabilidad.transaccion_venta v
  JOIN contabilidad.transaccion r ON r.id_transaccion_revertida = v.id_transaccion
 WHERE v.estado_documento <> 'ANULADO'
 ORDER BY v.id_transaccion;

-- 5. Clases cobradas más de una vez al mismo alumno. Puede haber pagos parciales legítimos.
SELECT '5. clase cobrada varias veces' AS consulta, v.id_clase_por_hora, v.id_cliente,
       count(*) AS cobros, sum(v.monto_total) AS total,
       array_agg(v.id_transaccion ORDER BY v.id_transaccion) AS transacciones
  FROM contabilidad.transaccion_venta v
 WHERE v.id_clase_por_hora IS NOT NULL AND v.estado_documento <> 'ANULADO'
   AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = v.id_transaccion)
 GROUP BY 2, 3 HAVING count(*) > 1
 ORDER BY 2;

-- 6. Productos y lotes con saldo negativo: se vendió más de lo que había. Requieren conteo
--    físico y un movimiento de ENTRADA; hasta entonces no se pueden vender.
SELECT '6. saldo negativo' AS consulta, s.id_bien, s.sku, s.nombre, NULL::bigint AS id_lote, s.cantidad_disponible
  FROM inventario.v_stock_bien s WHERE s.cantidad_disponible < 0
UNION ALL
SELECT '6. saldo negativo', l.id_bien, l.sku, l.nombre, l.id_lote, l.cantidad_disponible
  FROM inventario.v_stock_bien_lote l WHERE l.cantidad_disponible < 0
 ORDER BY 2, 5 NULLS FIRST;

-- 7. Movimientos que no suman ni restan porque no dicen si entran o salen.
SELECT '7. movimiento sin sentido' AS consulta, m.id_movimiento, m.id_bien, m.cantidad, m.tipo_movimiento
  FROM inventario.movimiento_detalle m
 WHERE COALESCE(m.tipo_movimiento, '') <> 'TRASPASO'
   AND lower(COALESCE(m.estado_registro, 'activo')) = 'activo'
   AND NOT (m.id_espacio_entrada IS NOT NULL AND m.id_espacio_salida IS NOT NULL)
   AND inventario.fn_signo_movimiento(m.tipo_movimiento, m.id_espacio_entrada, m.id_espacio_salida, m.estado_registro) = 0
 ORDER BY m.id_movimiento;

-- 8. Pagos al personal anteriores a la migración 041: no dicen a quién ni tienen asiento.
SELECT '8. pago sin asiento' AS consulta, id_pago, fecha_pago, haber_basico_pagado
  FROM administracion.empleado_registro_pago WHERE id_transaccion IS NULL
 ORDER BY id_pago;

-- 9. Clases con un motivo que no está en la lista actual: elegir uno al corregirlas.
SELECT '9. motivo fuera de lista' AS consulta, c.id_clase, c.hora_llegada, c.motivo
  FROM servicios_educativos.clase_por_hora c
 WHERE c.motivo NOT IN ('NIVELACIÓN', 'APOYO', 'REFORZAMIENTO', 'AVANCE', 'RECUPERACIÓN', 'EXAMEN', 'PRÁCTICO', 'OTRO')
 ORDER BY c.id_clase;

-- 10. Productos sin unidades pero con valor, o con valor negativo: diferencia de costo
--     anterior a la migración 040. El contador decide el asiento de ajuste.
SELECT '10. valor sin existencias' AS consulta, s.id_bien, s.sku, s.nombre, s.cantidad_disponible, s.valor_total
  FROM inventario.v_stock_bien s
 WHERE (s.cantidad_disponible = 0 AND s.valor_total <> 0) OR (s.cantidad_disponible > 0 AND s.valor_total < 0)
 ORDER BY s.id_bien;

-- 11. Saldos de paquete ya negativos: se consumió más de lo que consta como pagado.
SELECT '11. paquete negativo' AS consulta, a.id_persona_estudiante, c.codigo, SUM(m.haber - m.debe) AS saldo
  FROM contabilidad.cuenta_asignacion a
  JOIN contabilidad.cuenta c ON c.id_cuenta = a.id_cuenta
  JOIN contabilidad.v_movimiento_contable m ON m.id_cuenta = c.id_cuenta
 WHERE a.entidad_tipo = 'ESTUDIANTE_PAQUETE_DIFERIDO'
 GROUP BY 2, 3 HAVING SUM(m.haber - m.debe) < 0
 ORDER BY 2;

-- 12. Cuentas operativas cuyo tipo no corresponde a su uso.
SELECT '12. cuenta operativa de otro tipo' AS consulta, cfg.codigo, c.codigo AS cuenta, c.nombre_cuenta, g.sub_tipo
  FROM contabilidad.configuracion_cuenta_operativa cfg
  JOIN contabilidad.cuenta c ON c.id_cuenta = cfg.id_cuenta
  JOIN contabilidad.grupo_cuenta g ON g.id_grupo_cuenta = c.id_grupo_cuenta
 WHERE g.sub_tipo <> CASE WHEN cfg.codigo LIKE 'INGRESO%' THEN 'INGRESO'
                          WHEN cfg.codigo LIKE 'GASTO%' OR cfg.codigo LIKE 'COSTO%' THEN 'GASTO'
                          WHEN cfg.codigo LIKE 'CANAL%' OR cfg.codigo LIKE 'EXISTENCIAS%' THEN 'ACTIVO'
                          ELSE g.sub_tipo END;

-- 13. Pagos de sueldo con importes imposibles (negativos, infinitos, desmedidos) o con más
--     de dos decimales. La migración 041 los conserva como estaban.
SELECT '13. sueldo con importe imposible' AS consulta, p.id_pago, p.fecha_pago, i.concepto, i.importe
  FROM administracion.empleado_registro_pago p
  CROSS JOIN LATERAL (VALUES ('haber básico', p.haber_basico_pagado::numeric), ('comisiones', p.comisiones_totales_pagadas::numeric),
    ('aguinaldos', p.aguinaldos_totales_pagados::numeric), ('indemnización', p.indemnizacion_total_pagada::numeric),
    ('otros cargos', p.otros_cargos_pagados::numeric)) AS i(concepto, importe)
 WHERE i.importe < 0 OR i.importe >= 1e11 OR i.importe <> round(i.importe, 2)
 ORDER BY p.id_pago;

-- 14. Clases cobradas dos veces: ventas vigentes del mismo alumno y tutor con horarios que se
--     cruzan. La migración 044 impide las nuevas; de estas se anula la que sobre.
SELECT '14. clase cobrada dos veces' AS consulta, v.id_transaccion AS venta, p.id_transaccion AS venta_anterior,
       COALESCE(v.id_cliente, c.id_estudiante) AS id_alumno, c.id_tutor, c.hora_llegada, c.hora_salida, v.monto_total
  FROM contabilidad.transaccion_venta v
  JOIN servicios_educativos.clase_por_hora c ON c.id_clase = v.id_clase_por_hora
 CROSS JOIN LATERAL contabilidad.fn_venta_de_la_misma_clase(
         c.id_clase, COALESCE(v.id_cliente, c.id_estudiante), c.id_tutor, c.hora_llegada, c.hora_salida) p
 WHERE p.id_transaccion < v.id_transaccion
   AND c.estado_operativo <> 'ANULADA' AND lower(COALESCE(c.estado_registro, 'activo')) = 'activo'
   AND v.estado_documento = 'CONTABILIZADO' AND lower(COALESCE(v.estado_registro, 'activo')) = 'activo'
   AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = v.id_transaccion)
 ORDER BY v.id_transaccion;

-- 15. Clases por hora registradas en un espacio que no es un aula.
SELECT '15. clase fuera de un aula' AS consulta, c.id_clase, c.hora_llegada, e.id_espacio, e.tipo, e.nombre
  FROM servicios_educativos.clase_por_hora c JOIN infraestructura.espacio e ON e.id_espacio = c.id_aula
 WHERE e.tipo <> 'AULA'
 ORDER BY c.id_clase;

-- 16. Clases anotadas dos veces: vigentes, del mismo alumno y tutor, con horarios que se cruzan.
--     Se pagarían dos veces al tutor. De estas se anula la que sobre.
SELECT '16. clase anotada dos veces' AS consulta, c.id_clase, o.id_clase AS clase_anterior, c.id_estudiante, c.id_tutor,
       c.hora_llegada, c.hora_salida, o.hora_llegada AS llegada_anterior, o.hora_salida AS salida_anterior
  FROM servicios_educativos.clase_por_hora c
  JOIN servicios_educativos.clase_por_hora o
    ON o.id_tutor = c.id_tutor AND o.id_estudiante = c.id_estudiante AND o.id_clase < c.id_clase
   AND o.hora_llegada < COALESCE(c.hora_salida, c.hora_llegada + interval '1 minute')
   AND COALESCE(o.hora_salida, o.hora_llegada + interval '1 minute') > c.hora_llegada
 WHERE c.estado_operativo <> 'ANULADA' AND lower(COALESCE(c.estado_registro, 'activo')) = 'activo'
   AND o.estado_operativo <> 'ANULADA' AND lower(COALESCE(o.estado_registro, 'activo')) = 'activo'
 ORDER BY c.id_clase;

-- 17. Clases de curso en un espacio que no es un aula.
SELECT '17. clase de curso fuera de un aula' AS consulta, c.id_clase_curso, c.fecha, e.id_espacio, e.tipo, e.nombre
  FROM servicios_educativos.clase_curso c JOIN infraestructura.espacio e ON e.id_espacio = c.id_aula
 WHERE e.tipo <> 'AULA'
 ORDER BY c.id_clase_curso;

ROLLBACK;
