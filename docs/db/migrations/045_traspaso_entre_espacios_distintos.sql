-- 045_traspaso_entre_espacios_distintos.sql
-- Propósito:
--   Un traspaso lleva mercadería de un espacio a otro. Con el mismo espacio de salida y de
--   entrada no mueve nada y ensucia el historial del producto.
--
-- Datos: no modifica filas. Si quedó alguno anterior se avisa y se conserva; se puede dar de
-- baja, pero no volver a guardarlo igual. Idempotente.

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
