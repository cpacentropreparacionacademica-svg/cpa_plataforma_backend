-- 040_control_de_existencias.sql
-- Propósito:
--   1. La base impide que una salida deje existencias negativas, también con ventas
--      simultáneas.
--   2. Las vistas muestran el saldo real: antes un saldo negativo se mostraba como 0.
--   3. El costo de cada movimiento se guarda en bolivianos exactos (`costo_total`), y el
--      costo promedio sale del valor que queda, no del costo original de los lotes.
--   4. Un movimiento de inventario debe decir si entra o sale, y en qué espacio existente.
--   5. El inventario de una venta contabilizada no se edita; al anular entra con un
--      movimiento ligado al original.
--
-- Datos: no se modifica ninguna fila. Las reglas aplican a movimientos nuevos, así que un
-- saldo negativo histórico se ve en la vista y se corrige con un ajuste de entrada.

BEGIN;

ALTER TABLE inventario.movimiento_detalle
  ADD COLUMN IF NOT EXISTS costo_total numeric(18,2),
  ADD COLUMN IF NOT EXISTS id_movimiento_origen bigint;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'movimiento_detalle_id_movimiento_origen_fkey') THEN
    ALTER TABLE inventario.movimiento_detalle
      ADD CONSTRAINT movimiento_detalle_id_movimiento_origen_fkey
        FOREIGN KEY (id_movimiento_origen) REFERENCES inventario.movimiento_detalle (id_movimiento),
      ADD CONSTRAINT ck_movimiento_detalle_costo_total CHECK (costo_total IS NULL OR costo_total >= 0),
      -- NOT VALID: se exige a lo nuevo sin bloquear por espacios inexistentes antiguos.
      ADD CONSTRAINT movimiento_detalle_id_espacio_entrada_fkey
        FOREIGN KEY (id_espacio_entrada) REFERENCES infraestructura.espacio (id_espacio) NOT VALID,
      ADD CONSTRAINT movimiento_detalle_id_espacio_salida_fkey
        FOREIGN KEY (id_espacio_salida) REFERENCES infraestructura.espacio (id_espacio) NOT VALID;
  END IF;
END $$;

-- Cada salida se devuelve como mucho una vez.
CREATE UNIQUE INDEX IF NOT EXISTS ux_movimiento_detalle_devolucion
  ON inventario.movimiento_detalle (id_movimiento_origen) WHERE id_movimiento_origen IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_movimiento_detalle_bien_lote
  ON inventario.movimiento_detalle (id_bien, id_lote);

-- ---------------------------------------------------------------------------
-- Signo de un movimiento: única definición para vistas y controles
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION inventario.fn_signo_movimiento(
  p_tipo text, p_espacio_entrada bigint, p_espacio_salida bigint, p_estado text
) RETURNS integer LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
  SELECT CASE
    WHEN lower(COALESCE(p_estado, 'activo')) <> 'activo' THEN 0
    WHEN p_tipo IN ('VENTA', 'SALIDA') THEN -1
    WHEN p_tipo = 'ENTRADA' THEN 1
    WHEN p_tipo = 'TRASPASO' THEN 0
    WHEN p_espacio_entrada IS NOT NULL AND p_espacio_salida IS NULL THEN 1
    WHEN p_espacio_salida IS NOT NULL AND p_espacio_entrada IS NULL THEN -1
    ELSE 0
  END;
$fn$;

CREATE OR REPLACE VIEW inventario.v_stock_bien_lote AS
WITH movimientos AS (
  SELECT md.id_bien, md.id_lote,
         SUM(md.cantidad * inventario.fn_signo_movimiento(md.tipo_movimiento, md.id_espacio_entrada, md.id_espacio_salida, md.estado_registro)) AS cantidad_neta
    FROM inventario.movimiento_detalle md
   GROUP BY md.id_bien, md.id_lote
)
SELECT l.id_lote, l.id_bien, b.sku, b.nombre, l.lote_codigo, l.fecha_compra, l.fecha_vencimiento,
       COALESCE(l.costo_compra_unitario, l.precio_compra_unitario, b.costo_referencia, 0)::numeric(18,6) AS costo_unitario,
       l.cantidad_compra::numeric(18,6) AS cantidad_apertura,
       COALESCE(m.cantidad_neta, 0)::numeric(18,6) AS cantidad_movimientos,
       (l.cantidad_compra + COALESCE(m.cantidad_neta, 0))::numeric(18,6) AS cantidad_disponible
  FROM inventario.bien_lote l
  JOIN inventario.bien b ON b.id_bien = l.id_bien
  LEFT JOIN movimientos m ON m.id_bien = l.id_bien AND m.id_lote = l.id_lote
 WHERE lower(COALESCE(l.estado_registro, 'activo')) = 'activo';

-- valor_total: lo comprado más lo que entró menos lo que salió, a su costo registrado.
CREATE OR REPLACE VIEW inventario.v_stock_bien AS
WITH stock_lotes AS (
  SELECT s.id_bien, SUM(s.cantidad_disponible) AS cantidad,
         SUM(s.cantidad_disponible * s.costo_unitario) AS valor,
         SUM(s.cantidad_apertura * s.costo_unitario) AS valor_apertura
    FROM inventario.v_stock_bien_lote s
   GROUP BY s.id_bien
), movimientos AS (
  SELECT md.id_bien,
         SUM(CASE WHEN md.id_lote IS NULL THEN md.cantidad * f.signo ELSE 0 END) AS cantidad_sin_lote,
         SUM(f.signo * COALESCE(md.costo_total, md.cantidad * COALESCE(
           md.costo_unitario, l.costo_compra_unitario, l.precio_compra_unitario, b.costo_referencia, 0))) AS valor
    FROM inventario.movimiento_detalle md
    JOIN inventario.bien b ON b.id_bien = md.id_bien
    LEFT JOIN inventario.bien_lote l ON l.id_lote = md.id_lote
    CROSS JOIN LATERAL (SELECT inventario.fn_signo_movimiento(
      md.tipo_movimiento, md.id_espacio_entrada, md.id_espacio_salida, md.estado_registro) AS signo) f
   WHERE md.id_lote IS NULL OR lower(COALESCE(l.estado_registro, 'activo')) = 'activo'
   GROUP BY md.id_bien
), saldo AS (
  SELECT b.id_bien,
         (COALESCE(sl.cantidad, 0) + COALESCE(m.cantidad_sin_lote, 0)) AS cantidad,
         (COALESCE(sl.valor_apertura, 0) + COALESCE(m.valor, 0)) AS valor_total,
         COALESCE(sl.valor, 0) AS valor_lotes,
         sl.cantidad AS cantidad_lotes
    FROM inventario.bien b
    LEFT JOIN stock_lotes sl ON sl.id_bien = b.id_bien
    LEFT JOIN movimientos m ON m.id_bien = b.id_bien
)
SELECT b.id_bien, b.sku, b.nombre, b.tipo, b.categoria, b.imagen_url, b.precio_referencia,
       b.costo_referencia, b.moneda_referencia, b.metodo_valuacion,
       b.controla_inventario_loteable, b.controla_inventario_no_loteable, b.es_producto_tienda,
       b.estado_registro,
       s.cantidad AS cantidad_disponible,
       s.valor_lotes::numeric(18,6) AS valor_lotes,
       CASE WHEN s.cantidad > 0 AND s.valor_total > 0 THEN (s.valor_total / s.cantidad)::numeric(18,6)
            WHEN s.cantidad_lotes > 0 AND s.valor_lotes > 0 THEN (s.valor_lotes / s.cantidad_lotes)::numeric(18,6)
            ELSE COALESCE(b.costo_referencia, 0)::numeric(18,6)
       END AS costo_promedio,
       s.valor_total::numeric(18,6) AS valor_total
  FROM inventario.bien b
  JOIN saldo s ON s.id_bien = b.id_bien;

-- ---------------------------------------------------------------------------
-- Controles
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION inventario.fn_saldo_existencias(p_bien bigint, p_lote bigint)
RETURNS numeric LANGUAGE sql STABLE AS $fn$
  SELECT COALESCE((SELECT l.cantidad_compra FROM inventario.bien_lote l
                    WHERE l.id_lote = p_lote AND lower(COALESCE(l.estado_registro, 'activo')) = 'activo'), 0)
       + COALESCE((SELECT SUM(md.cantidad * inventario.fn_signo_movimiento(
                     md.tipo_movimiento, md.id_espacio_entrada, md.id_espacio_salida, md.estado_registro))
                     FROM inventario.movimiento_detalle md
                    WHERE md.id_bien = p_bien AND md.id_lote IS NOT DISTINCT FROM p_lote), 0);
$fn$;

CREATE OR REPLACE FUNCTION inventario.fn_exigir_existencias(p_bien bigint, p_lote bigint)
RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE
  v_nombre text;
  v_saldo numeric;
BEGIN
  SELECT b.nombre INTO v_nombre FROM inventario.bien b
   WHERE b.id_bien = p_bien AND (b.controla_inventario_loteable OR b.controla_inventario_no_loteable);
  IF NOT FOUND THEN RETURN; END IF;
  v_saldo := inventario.fn_saldo_existencias(p_bien, p_lote);
  IF v_saldo < 0 THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514', CONSTRAINT = 'ck_stock_no_negativo', COLUMN = 'cantidad',
      MESSAGE = format('Stock insuficiente de %s: la operación dejaría el saldo en %s.', v_nombre, trim_scale(v_saldo));
  END IF;
END $fn$;

CREATE OR REPLACE FUNCTION inventario.fn_movimiento_antes()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.id_transaccion IS NOT NULL
     AND contabilidad.fn_transaccion_contabilizada(OLD.id_transaccion)
     AND (TG_OP = 'DELETE' OR to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
      MESSAGE = 'El movimiento de inventario pertenece a una venta contabilizada y no se edita. Anula la venta.';
  END IF;

  IF TG_OP <> 'DELETE' AND inventario.fn_signo_movimiento(
       NEW.tipo_movimiento, NEW.id_espacio_entrada, NEW.id_espacio_salida, 'Activo') = 0
     AND (NEW.tipo_movimiento IS DISTINCT FROM 'TRASPASO'
          OR NEW.id_espacio_entrada IS NULL OR NEW.id_espacio_salida IS NULL)
     AND (TG_OP = 'INSERT' OR (NEW.tipo_movimiento, NEW.id_espacio_entrada, NEW.id_espacio_salida)
          IS DISTINCT FROM (OLD.tipo_movimiento, OLD.id_espacio_entrada, OLD.id_espacio_salida)) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_movimiento_sentido', COLUMN = 'tipo_movimiento',
      MESSAGE = 'Indica si el movimiento entra o sale: usa ENTRADA o SALIDA, o el espacio correspondiente. '
        || 'Un traspaso necesita espacio de salida y de entrada.';
  END IF;

  -- Un bien a la vez, siempre en el mismo orden: dos salidas simultáneas no leen el mismo saldo.
  PERFORM 1 FROM inventario.bien b
    WHERE b.id_bien IN (CASE WHEN TG_OP <> 'INSERT' THEN OLD.id_bien END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.id_bien END)
    ORDER BY b.id_bien FOR NO KEY UPDATE;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $fn$;

CREATE OR REPLACE FUNCTION inventario.fn_movimiento_despues()
RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  v_antes numeric := 0;
  v_despues numeric := 0;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    v_antes := OLD.cantidad * inventario.fn_signo_movimiento(OLD.tipo_movimiento, OLD.id_espacio_entrada, OLD.id_espacio_salida, OLD.estado_registro);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    v_despues := NEW.cantidad * inventario.fn_signo_movimiento(NEW.tipo_movimiento, NEW.id_espacio_entrada, NEW.id_espacio_salida, NEW.estado_registro);
  END IF;

  -- Solo se rechaza lo que reduce: un ajuste de entrada puede arreglar un saldo histórico.
  IF TG_OP = 'UPDATE' AND (OLD.id_bien, OLD.id_lote) IS NOT DISTINCT FROM (NEW.id_bien, NEW.id_lote) THEN
    IF v_despues < v_antes THEN PERFORM inventario.fn_exigir_existencias(NEW.id_bien, NEW.id_lote); END IF;
    RETURN NULL;
  END IF;
  IF v_antes > 0 THEN PERFORM inventario.fn_exigir_existencias(OLD.id_bien, OLD.id_lote); END IF;
  IF v_despues < 0 THEN PERFORM inventario.fn_exigir_existencias(NEW.id_bien, NEW.id_lote); END IF;
  RETURN NULL;
END $fn$;

CREATE OR REPLACE FUNCTION inventario.fn_lote_antes()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  PERFORM 1 FROM inventario.bien b WHERE b.id_bien = OLD.id_bien FOR NO KEY UPDATE;
  IF TG_OP = 'UPDATE' AND (NEW.id_bien, NEW.costo_compra_unitario, NEW.precio_compra_unitario)
       IS DISTINCT FROM (OLD.id_bien, OLD.costo_compra_unitario, OLD.precio_compra_unitario)
     AND EXISTS (SELECT 1 FROM inventario.movimiento_detalle md
                  WHERE md.id_lote = OLD.id_lote AND md.id_transaccion IS NOT NULL) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
      MESSAGE = format('El lote %s ya tiene ventas contabilizadas: su producto y su costo no pueden cambiar.', OLD.lote_codigo);
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $fn$;

CREATE OR REPLACE FUNCTION inventario.fn_lote_despues()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF lower(COALESCE(NEW.estado_registro, 'activo')) = 'activo' THEN
    PERFORM inventario.fn_exigir_existencias(OLD.id_bien, OLD.id_lote);
  -- Un lote inactivo sale de las existencias. Si ya tuvo ventas contabilizadas, hacerlo
  -- con saldo pendiente borraría mercadería sin asiento.
  ELSIF inventario.fn_saldo_existencias(NEW.id_bien, NEW.id_lote) + NEW.cantidad_compra <> 0
    AND EXISTS (SELECT 1 FROM inventario.movimiento_detalle md
                 WHERE md.id_lote = NEW.id_lote AND md.id_transaccion IS NOT NULL) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_lote_con_existencias',
      MESSAGE = format('El lote %s todavía tiene existencias y no puede desactivarse. '
        || 'Registra primero la salida de lo que queda.', NEW.lote_codigo);
  END IF;
  RETURN NULL;
END $fn$;

DROP TRIGGER IF EXISTS trg_movimiento_antes ON inventario.movimiento_detalle;
CREATE TRIGGER trg_movimiento_antes BEFORE INSERT OR UPDATE OR DELETE ON inventario.movimiento_detalle
  FOR EACH ROW EXECUTE FUNCTION inventario.fn_movimiento_antes();
DROP TRIGGER IF EXISTS trg_movimiento_despues ON inventario.movimiento_detalle;
CREATE TRIGGER trg_movimiento_despues AFTER INSERT OR UPDATE OR DELETE ON inventario.movimiento_detalle
  FOR EACH ROW EXECUTE FUNCTION inventario.fn_movimiento_despues();
DROP TRIGGER IF EXISTS trg_lote_antes ON inventario.bien_lote;
CREATE TRIGGER trg_lote_antes BEFORE UPDATE OR DELETE ON inventario.bien_lote
  FOR EACH ROW EXECUTE FUNCTION inventario.fn_lote_antes();
DROP TRIGGER IF EXISTS trg_lote_despues ON inventario.bien_lote;
CREATE TRIGGER trg_lote_despues AFTER UPDATE OF cantidad_compra, estado_registro, id_bien ON inventario.bien_lote
  FOR EACH ROW EXECUTE FUNCTION inventario.fn_lote_despues();

COMMIT;
