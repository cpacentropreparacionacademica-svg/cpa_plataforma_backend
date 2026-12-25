-- 036_cuentas_venta_tienda.sql
-- Propósito:
--   Dar cuentas propias a la venta y al costo de los productos de tienda.
--
-- Por qué:
--   025 quiso crear `4.1.05.001` y `5.7.001` para la tienda, pero esos códigos ya
--   existían con otro significado («Ingresos capacitación empresas» y «Hosting y
--   servidores»). La tienda contabilizaba ahí.
--
-- Datos: NO se toca ninguna venta ya contabilizada ni se renombran o desactivan las
-- cuentas anteriores. Lo ya registrado se corrige con un asiento de reclasificación que
-- decide el contador: ver docs/db/diagnostico-ventas-tienda-cuentas.sql.
--
-- La configuración solo se cambia si hoy apunta a la cuenta equivocada y esa cuenta
-- conserva su nombre original; una configuración elegida por el contador se respeta.

BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.fn_cuenta_tienda(
  p_codigos_grupo text[], p_codigo_padre text, p_nombre_grupo text, p_nombre_cuenta text,
  p_sub_tipo text, p_orden int
) RETURNS bigint LANGUAGE plpgsql AS $fn$
DECLARE
  v_codigo text;
  v_id_grupo bigint;
  v_id_cuenta bigint;
BEGIN
  -- Una corrida anterior (o el contador) ya pudo crearla.
  SELECT c.id_cuenta INTO v_id_cuenta
    FROM contabilidad.cuenta c
    JOIN contabilidad.grupo_cuenta g ON g.id_grupo_cuenta = c.id_grupo_cuenta
   WHERE c.nombre_cuenta = p_nombre_cuenta AND g.sub_tipo = p_sub_tipo
     AND lower(COALESCE(c.estado_registro, 'Activo')) = 'activo'
     AND lower(COALESCE(g.estado_registro, 'Activo')) = 'activo'
   ORDER BY c.id_cuenta LIMIT 1;
  IF v_id_cuenta IS NOT NULL THEN RETURN v_id_cuenta; END IF;

  -- Primer código que nadie usa: ni como grupo ni como prefijo de una cuenta.
  SELECT candidato INTO v_codigo
    FROM unnest(p_codigos_grupo) WITH ORDINALITY AS u(candidato, orden)
   WHERE NOT EXISTS (SELECT 1 FROM contabilidad.grupo_cuenta g WHERE g.codigo = candidato)
     AND NOT EXISTS (SELECT 1 FROM contabilidad.cuenta c WHERE c.codigo LIKE candidato || '.%')
   ORDER BY orden LIMIT 1;
  IF v_codigo IS NULL THEN
    RAISE EXCEPTION 'No hay un código libre para «%» bajo el grupo %.', p_nombre_grupo, p_codigo_padre;
  END IF;

  INSERT INTO contabilidad.grupo_cuenta (codigo, nombre, id_parent, tipo, sub_tipo, sub_grupo, orden_reporte)
  VALUES (v_codigo, p_nombre_grupo,
          (SELECT id_grupo_cuenta FROM contabilidad.grupo_cuenta WHERE codigo = p_codigo_padre),
          'RESULTADOS', p_sub_tipo, 'ORDINARIO', p_orden)
  RETURNING id_grupo_cuenta INTO v_id_grupo;

  INSERT INTO contabilidad.cuenta (codigo, nombre_cuenta, id_grupo_cuenta)
  VALUES (v_codigo || '.001', p_nombre_cuenta, v_id_grupo)
  RETURNING id_cuenta INTO v_id_cuenta;
  RETURN v_id_cuenta;
END $fn$;

DO $$
DECLARE
  v_ingreso bigint;
  v_costo bigint;
BEGIN
  v_ingreso := pg_temp.fn_cuenta_tienda(
    ARRAY(SELECT '4.1.' || lpad(n::text, 2, '0') FROM generate_series(7, 99) n), '4.1',
    'Ingresos por venta de productos de tienda', 'Ingresos por venta de productos de tienda', 'INGRESO', 57);
  v_costo := pg_temp.fn_cuenta_tienda(
    ARRAY(SELECT '5.' || n FROM generate_series(16, 99) n), '5',
    'Costo de venta de mercadería', 'Costo de venta de mercadería de tienda', 'GASTO', 90);

  UPDATE contabilidad.configuracion_cuenta_operativa cfg
     SET id_cuenta = v_ingreso
    FROM contabilidad.cuenta c
   WHERE cfg.codigo = 'INGRESO_VENTA_PRODUCTO_TIENDA'
     AND c.id_cuenta = cfg.id_cuenta
     AND c.codigo = '4.1.05.001' AND c.nombre_cuenta ILIKE '%capacitaci_n%';

  UPDATE contabilidad.configuracion_cuenta_operativa cfg
     SET id_cuenta = v_costo
    FROM contabilidad.cuenta c
   WHERE cfg.codigo = 'COSTO_VENTA_PRODUCTO_TIENDA'
     AND c.id_cuenta = cfg.id_cuenta
     AND c.codigo = '5.7.001' AND c.nombre_cuenta ILIKE '%hosting%';
END $$;

COMMIT;
