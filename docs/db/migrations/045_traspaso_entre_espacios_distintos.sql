-- 045_traspaso_entre_espacios_distintos.sql
-- Propósito:
--   Un traspaso lleva mercadería de un espacio a otro. Con el mismo espacio de salida y de
--   entrada no mueve nada y ensucia el historial del producto.
--
-- Datos: no modifica filas. Si quedó alguno anterior se avisa y se conserva; se puede dar de
-- baja, pero no volver a guardarlo igual. Idempotente.

-- Con la API en marcha se espera el turno sin trabar a nadie. La función nace en la 050: en una
-- base nueva, donde esta migración corre antes, todavía no hay a quién esperar.
DO $do$
BEGIN
  IF to_regprocedure('infraestructura.fn_bloquear_para_migrar(text[], text)') IS NOT NULL THEN
    PERFORM infraestructura.fn_bloquear_para_migrar(ARRAY['inventario.movimiento_detalle'], 'ACCESS EXCLUSIVE');
  END IF;
END $do$;

DO $do$
DECLARE
  v_previos text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_traspaso_espacios_distintos'
                    AND conrelid = 'inventario.movimiento_detalle'::regclass) THEN
    ALTER TABLE inventario.movimiento_detalle
      ADD CONSTRAINT ck_traspaso_espacios_distintos CHECK (
        tipo_movimiento IS DISTINCT FROM 'TRASPASO'
        OR id_espacio_entrada IS DISTINCT FROM id_espacio_salida
        OR lower(COALESCE(estado_registro, 'activo')) <> 'activo') NOT VALID;
  END IF;

  SELECT string_agg(m.id_movimiento::text, ', ' ORDER BY m.id_movimiento) INTO v_previos
    FROM inventario.movimiento_detalle m
   WHERE m.tipo_movimiento = 'TRASPASO' AND m.id_espacio_entrada IS NOT DISTINCT FROM m.id_espacio_salida
     AND lower(COALESCE(m.estado_registro, 'activo')) = 'activo';
  IF v_previos IS NULL THEN
    ALTER TABLE inventario.movimiento_detalle VALIDATE CONSTRAINT ck_traspaso_espacios_distintos;
  ELSE
    RAISE WARNING 'Hay traspasos anteriores con el mismo espacio de salida y de entrada. No se modificaron: %.', v_previos;
  END IF;
END $do$;
