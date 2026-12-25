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
--   6. El costo de una salida lo fija el sistema según el método del producto, y la salida
--      que agota las existencias se lleva todo el valor: sin mercadería no queda valor.
--   7. Lo que ya sirvió para costear una venta o una salida (compra, costo, método) no se
--      cambia después: se corrige con un movimiento de ajuste.
--
-- Datos: no se modifica ninguna fila. Las reglas aplican a movimientos nuevos, así que un
-- saldo negativo histórico se ve en la vista y se corrige con un ajuste de entrada.

BEGIN;

ALTER TABLE inventario.movimiento_detalle
  ADD COLUMN IF NOT EXISTS costo_total numeric(18,2),
  ADD COLUMN IF NOT EXISTS id_movimiento_origen bigint,
  -- Cuándo se registró, aunque la fecha del movimiento sea otra. Lo anterior queda en NULL.
  ADD COLUMN IF NOT EXISTS fecha_registro timestamptz;
ALTER TABLE inventario.movimiento_detalle ALTER COLUMN fecha_registro SET DEFAULT now();

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'movimiento_detalle_id_movimiento_origen_fkey') THEN
    ALTER TABLE inventario.movimiento_detalle
      ADD CONSTRAINT movimiento_detalle_id_movimiento_origen_fkey
        FOREIGN KEY (id_movimiento_origen) REFERENCES inventario.movimiento_detalle (id_movimiento),
      ADD CONSTRAINT ck_movimiento_detalle_costo_total CHECK (costo_total IS NULL OR costo_total >= 0),
      -- 'NaN' es mayor que cualquier número: pasa «> 0» y deja el saldo del producto en NaN para siempre.
      ADD CONSTRAINT ck_movimiento_detalle_numeros CHECK (
        cantidad <> 'NaN' AND costo_unitario IS DISTINCT FROM 'NaN' AND costo_total IS DISTINCT FROM 'NaN') NOT VALID,
      -- NOT VALID: se exige a lo nuevo sin bloquear por espacios inexistentes antiguos.
      ADD CONSTRAINT movimiento_detalle_id_espacio_entrada_fkey
        FOREIGN KEY (id_espacio_entrada) REFERENCES infraestructura.espacio (id_espacio) NOT VALID,
      ADD CONSTRAINT movimiento_detalle_id_espacio_salida_fkey
        FOREIGN KEY (id_espacio_salida) REFERENCES infraestructura.espacio (id_espacio) NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_bien_lote_costos_numericos') THEN
    ALTER TABLE inventario.bien_lote ADD CONSTRAINT ck_bien_lote_costos_numericos CHECK (
      costo_compra_unitario IS DISTINCT FROM 'NaN' AND precio_compra_unitario IS DISTINCT FROM 'NaN') NOT VALID;
    ALTER TABLE inventario.bien ADD CONSTRAINT ck_bien_costo_numerico CHECK (costo_referencia IS DISTINCT FROM 'NaN') NOT VALID;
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

-- valor_libros: lo comprado, en centavos, menos lo que salió a su costo registrado.
CREATE OR REPLACE VIEW inventario.v_stock_bien_lote AS
WITH movimientos AS (
  SELECT md.id_bien, md.id_lote, SUM(md.cantidad * f.signo) AS cantidad_neta,
         SUM(f.signo * COALESCE(md.costo_total, round(md.cantidad * COALESCE(
           md.costo_unitario, l.costo_compra_unitario, l.precio_compra_unitario, b.costo_referencia, 0), 2))) AS valor_neto
    FROM inventario.movimiento_detalle md
    JOIN inventario.bien b ON b.id_bien = md.id_bien
    JOIN inventario.bien_lote l ON l.id_lote = md.id_lote
    CROSS JOIN LATERAL (SELECT inventario.fn_signo_movimiento(
      md.tipo_movimiento, md.id_espacio_entrada, md.id_espacio_salida, md.estado_registro) AS signo) f
   GROUP BY md.id_bien, md.id_lote
)
SELECT l.id_lote, l.id_bien, b.sku, b.nombre, l.lote_codigo, l.fecha_compra, l.fecha_vencimiento,
       COALESCE(l.costo_compra_unitario, l.precio_compra_unitario, b.costo_referencia, 0)::numeric(18,6) AS costo_unitario,
       l.cantidad_compra::numeric(18,6) AS cantidad_apertura,
       COALESCE(m.cantidad_neta, 0)::numeric(18,6) AS cantidad_movimientos,
       (l.cantidad_compra + COALESCE(m.cantidad_neta, 0))::numeric(18,6) AS cantidad_disponible,
       (round(l.cantidad_compra * COALESCE(l.costo_compra_unitario, l.precio_compra_unitario, b.costo_referencia, 0), 2)
         + COALESCE(m.valor_neto, 0))::numeric(18,2) AS valor_libros
  FROM inventario.bien_lote l
  JOIN inventario.bien b ON b.id_bien = l.id_bien
  LEFT JOIN movimientos m ON m.id_bien = l.id_bien AND m.id_lote = l.id_lote
 WHERE lower(COALESCE(l.estado_registro, 'activo')) = 'activo'
    -- Un lote agotado e inactivo ya no tiene unidades, pero con costo promedio su diferencia
    -- de valor sigue repartida entre los demás: quitarlo descuadraría el producto.
    OR (m.id_lote IS NOT NULL AND l.cantidad_compra + m.cantidad_neta = 0);

-- valor_total: lo comprado más lo que entró menos lo que salió, a su costo registrado.
CREATE OR REPLACE VIEW inventario.v_stock_bien AS
WITH stock_lotes AS (
  SELECT s.id_bien, SUM(s.cantidad_disponible) AS cantidad,
         SUM(s.cantidad_disponible * s.costo_unitario) AS valor,
         SUM(s.valor_libros) AS valor_libros
    FROM inventario.v_stock_bien_lote s
   GROUP BY s.id_bien
), sin_lote AS (
  SELECT md.id_bien, SUM(md.cantidad * f.signo) AS cantidad,
         SUM(f.signo * COALESCE(md.costo_total,
           round(md.cantidad * COALESCE(md.costo_unitario, b.costo_referencia, 0), 2))) AS valor
    FROM inventario.movimiento_detalle md
    JOIN inventario.bien b ON b.id_bien = md.id_bien
    CROSS JOIN LATERAL (SELECT inventario.fn_signo_movimiento(
      md.tipo_movimiento, md.id_espacio_entrada, md.id_espacio_salida, md.estado_registro) AS signo) f
   WHERE md.id_lote IS NULL
   GROUP BY md.id_bien
), saldo AS (
  SELECT b.id_bien,
         (COALESCE(sl.cantidad, 0) + COALESCE(m.cantidad, 0)) AS cantidad,
         (COALESCE(sl.valor_libros, 0) + COALESCE(m.valor, 0)) AS valor_total,
         COALESCE(sl.valor, 0) AS valor_lotes,
         sl.cantidad AS cantidad_lotes
    FROM inventario.bien b
    LEFT JOIN stock_lotes sl ON sl.id_bien = b.id_bien
    LEFT JOIN sin_lote m ON m.id_bien = b.id_bien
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

-- Costo de un movimiento. Una entrada vale lo que costó; una salida, lo que dicen los libros
-- según el método del producto (0 si entró sin costo). p_cantidad_previa y p_valor_previo descuentan el efecto que
-- el propio movimiento ya tenía cuando se está corrigiendo.
CREATE OR REPLACE FUNCTION inventario.fn_costo_movimiento(
  p_signo int, p_bien bigint, p_lote bigint, p_cantidad numeric, p_costo_unitario numeric,
  p_cantidad_previa numeric DEFAULT 0, p_valor_previo numeric DEFAULT 0
) RETURNS numeric LANGUAGE plpgsql STABLE AS $fn$
DECLARE
  v_metodo text;
  v_cantidad numeric;
  v_valor numeric;
  v_cantidad_lote numeric;
  v_valor_lote numeric;
  v_unitario numeric;
BEGIN
  SELECT COALESCE(b.metodo_valuacion, 'PROM'), s.cantidad_disponible - p_cantidad_previa, s.valor_total - p_valor_previo,
         COALESCE(p_costo_unitario, (SELECT COALESCE(l.costo_compra_unitario, l.precio_compra_unitario)
                                       FROM inventario.bien_lote l WHERE l.id_lote = p_lote), b.costo_referencia, 0)
    INTO v_metodo, v_cantidad, v_valor, v_unitario
    FROM inventario.bien b JOIN inventario.v_stock_bien s ON s.id_bien = b.id_bien
   WHERE b.id_bien = p_bien;

  -- Un valor negativo solo viene de antes de esta regla; ahí se usa el costo unitario.
  IF p_signo >= 0 OR COALESCE(v_cantidad, 0) <= 0 OR v_valor < 0 THEN
    RETURN round(p_cantidad * v_unitario, 2);
  END IF;
  IF p_cantidad >= v_cantidad THEN RETURN v_valor; END IF;
  IF v_metodo <> 'PROM' AND p_lote IS NOT NULL THEN
    SELECT s.cantidad_disponible - p_cantidad_previa, s.valor_libros - p_valor_previo
      INTO v_cantidad_lote, v_valor_lote
      FROM inventario.v_stock_bien_lote s WHERE s.id_lote = p_lote;
    IF v_cantidad_lote > 0 AND v_valor_lote >= 0 THEN
      RETURN LEAST(round(v_valor_lote * LEAST(p_cantidad / v_cantidad_lote, 1), 2), v_valor);
    END IF;
  END IF;
  RETURN LEAST(round(v_valor * p_cantidad / v_cantidad, 2), v_valor);
END $fn$;

CREATE OR REPLACE FUNCTION inventario.fn_movimiento_antes()
RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  v_signo_antes int := 0;
  v_signo int := 0;
  v_cambia_valor boolean := true;
  v_mismo_origen boolean := false;
  v_valor_antes numeric := 0;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.id_transaccion IS NOT NULL
     AND contabilidad.fn_transaccion_contabilizada(OLD.id_transaccion)
     AND (TG_OP = 'DELETE' OR to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD)) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
      MESSAGE = 'El movimiento de inventario pertenece a una venta contabilizada y no se edita. Anula la venta.';
  END IF;

  -- De un espacio a otro distinto solo puede ser un traspaso: la pantalla actual no envía el tipo.
  IF TG_OP = 'INSERT' AND NEW.tipo_movimiento IS NULL AND NEW.id_espacio_entrada <> NEW.id_espacio_salida THEN
    NEW.tipo_movimiento := 'TRASPASO';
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

  IF TG_OP = 'INSERT' THEN NEW.fecha_registro := now(); END IF;

  -- Un bien a la vez, siempre en el mismo orden: dos salidas simultáneas no leen el mismo saldo.
  PERFORM 1 FROM inventario.bien b
    WHERE b.id_bien IN (CASE WHEN TG_OP <> 'INSERT' THEN OLD.id_bien END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.id_bien END)
    ORDER BY b.id_bien FOR NO KEY UPDATE;

  IF TG_OP <> 'INSERT' THEN
    v_signo_antes := inventario.fn_signo_movimiento(OLD.tipo_movimiento, OLD.id_espacio_entrada, OLD.id_espacio_salida, OLD.estado_registro);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    v_signo := inventario.fn_signo_movimiento(NEW.tipo_movimiento, NEW.id_espacio_entrada, NEW.id_espacio_salida, NEW.estado_registro);
  END IF;
  IF TG_OP = 'UPDATE' THEN
    v_valor_antes := COALESCE(OLD.costo_total,
      inventario.fn_costo_movimiento(1, OLD.id_bien, OLD.id_lote, OLD.cantidad, OLD.costo_unitario));
    v_cambia_valor := (NEW.id_bien, NEW.id_lote, NEW.cantidad, NEW.costo_unitario, COALESCE(NEW.costo_total, v_valor_antes), v_signo)
      IS DISTINCT FROM (OLD.id_bien, OLD.id_lote, OLD.cantidad, OLD.costo_unitario, v_valor_antes, v_signo_antes);
  END IF;
  IF TG_OP <> 'INSERT' AND v_cambia_valor AND (v_signo_antes <> 0 OR v_signo <> 0) AND EXISTS (
       SELECT 1 FROM inventario.movimiento_detalle md JOIN inventario.bien b ON b.id_bien = md.id_bien
        WHERE md.id_bien = OLD.id_bien AND md.id_movimiento > OLD.id_movimiento
          AND (md.id_transaccion IS NOT NULL OR inventario.fn_signo_movimiento(
                 md.tipo_movimiento, md.id_espacio_entrada, md.id_espacio_salida, md.estado_registro) < 0)
          AND (COALESCE(b.metodo_valuacion, 'PROM') = 'PROM' OR md.id_lote IS NOT DISTINCT FROM OLD.id_lote)) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
      MESSAGE = 'Después de este movimiento hubo ventas o salidas que usaron su costo. '
        || 'No lo edites: registra una ENTRADA o SALIDA de ajuste.';
  END IF;

  -- Un lote de otro producto no movería el saldo de ninguno de los dos.
  IF v_signo <> 0 AND v_cambia_valor AND EXISTS (
       SELECT 1 FROM inventario.bien_lote l WHERE l.id_lote = NEW.id_lote AND l.id_bien <> NEW.id_bien) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_lote_de_otro_producto', COLUMN = 'id_lote',
      MESSAGE = 'El lote elegido es de otro producto.';
  END IF;
  -- Lo que entre a un lote dado de baja no se vería ni podría venderse.
  IF v_signo > 0 AND v_cambia_valor AND EXISTS (
       SELECT 1 FROM inventario.bien_lote l
        WHERE l.id_lote = NEW.id_lote AND lower(COALESCE(l.estado_registro, 'activo')) <> 'activo') THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_lote_inactivo', COLUMN = 'id_lote',
      MESSAGE = 'El lote está dado de baja y no recibe existencias. Reactívalo o elige otro lote.';
  END IF;

  -- Una venta y su devolución ya traen su costo exacto; el resto lo calcula la base.
  IF TG_OP <> 'DELETE' AND v_cambia_valor AND v_signo <> 0
     AND (NEW.costo_total IS NULL OR (TG_OP = 'UPDATE' AND NEW.costo_total IS NOT DISTINCT FROM OLD.costo_total)) THEN
    v_mismo_origen := TG_OP = 'UPDATE' AND NEW.id_bien = OLD.id_bien
      AND (NEW.id_lote IS NOT DISTINCT FROM OLD.id_lote);
    NEW.costo_total := inventario.fn_costo_movimiento(
      v_signo, NEW.id_bien, NEW.id_lote, NEW.cantidad, NEW.costo_unitario,
      CASE WHEN v_mismo_origen THEN v_signo_antes * OLD.cantidad ELSE 0 END,
      CASE WHEN v_mismo_origen THEN v_signo_antes * v_valor_antes ELSE 0 END);
    IF v_signo < 0 AND NEW.cantidad > 0 THEN NEW.costo_unitario := round(NEW.costo_total / NEW.cantidad, 6); END IF;
  END IF;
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

-- ¿Alguna venta o salida ya se costeó contando con este lote? Con promedio, basta una
-- posterior a la compra; con PEPS o UEPS, una que saliera de él.
CREATE OR REPLACE FUNCTION inventario.fn_lote_ya_costeado(p_bien bigint, p_lote bigint, p_registro timestamptz)
RETURNS boolean LANGUAGE sql STABLE AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM inventario.movimiento_detalle md
      JOIN inventario.bien b ON b.id_bien = md.id_bien
      LEFT JOIN contabilidad.transaccion t ON t.id_transaccion = md.id_transaccion
     WHERE md.id_bien = p_bien
       AND (md.id_transaccion IS NOT NULL OR inventario.fn_signo_movimiento(
              md.tipo_movimiento, md.id_espacio_entrada, md.id_espacio_salida, md.estado_registro) < 0)
       AND (md.id_lote = p_lote
            OR (COALESCE(b.metodo_valuacion, 'PROM') = 'PROM' AND COALESCE(t.fecha_registro, md.fecha_registro, md.fecha_movimiento)
                    >= COALESCE(p_registro, '-infinity'::timestamptz))));
$fn$;

CREATE OR REPLACE FUNCTION inventario.fn_lote_antes()
RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  v_referencia numeric;
BEGIN
  SELECT b.costo_referencia INTO v_referencia FROM inventario.bien b
   WHERE b.id_bien = CASE WHEN TG_OP = 'INSERT' THEN NEW.id_bien ELSE OLD.id_bien END FOR NO KEY UPDATE;

  IF TG_OP = 'INSERT' THEN
    -- El costo queda escrito en el lote: cambiar después la referencia no revaloriza lo comprado.
    IF NEW.costo_compra_unitario IS NULL AND NEW.precio_compra_unitario IS NULL THEN
      NEW.costo_compra_unitario := v_referencia;
    END IF;
    RETURN NEW;
  END IF;

  IF (TG_OP = 'DELETE'
      OR (NEW.id_bien, NEW.cantidad_compra, COALESCE(NEW.costo_compra_unitario, NEW.precio_compra_unitario, v_referencia, 0))
         IS DISTINCT FROM
         (OLD.id_bien, OLD.cantidad_compra, COALESCE(OLD.costo_compra_unitario, OLD.precio_compra_unitario, v_referencia, 0)))
     AND inventario.fn_lote_ya_costeado(OLD.id_bien, OLD.id_lote, OLD.fecha_registro) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
      MESSAGE = format('El lote %s ya sirvió para costear ventas o salidas: su producto, cantidad y costo no '
        || 'pueden cambiar. Registra una ENTRADA o SALIDA de ajuste.', OLD.lote_codigo);
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $fn$;

CREATE OR REPLACE FUNCTION inventario.fn_lote_despues()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF lower(COALESCE(NEW.estado_registro, 'activo')) = 'activo' THEN
    PERFORM inventario.fn_exigir_existencias(OLD.id_bien, OLD.id_lote);
  -- Un lote inactivo sale de las existencias. Si ya hubo salidas que contaron con él, hacerlo
  -- con saldo pendiente borraría mercadería sin asiento.
  ELSIF lower(COALESCE(OLD.estado_registro, 'activo')) = 'activo'
    AND inventario.fn_saldo_existencias(NEW.id_bien, NEW.id_lote) + NEW.cantidad_compra <> 0
    AND inventario.fn_lote_ya_costeado(NEW.id_bien, NEW.id_lote, NEW.fecha_registro) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_lote_con_existencias',
      MESSAGE = format('El lote %s todavía tiene existencias y no puede desactivarse. '
        || 'Registra primero la salida de lo que queda.', NEW.lote_codigo);
  END IF;
  RETURN NULL;
END $fn$;

CREATE OR REPLACE FUNCTION inventario.fn_bien_antes()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF (NEW.metodo_valuacion, NEW.controla_inventario_loteable, NEW.controla_inventario_no_loteable)
       IS DISTINCT FROM (OLD.metodo_valuacion, OLD.controla_inventario_loteable, OLD.controla_inventario_no_loteable)
     AND EXISTS (SELECT 1 FROM inventario.v_stock_bien s WHERE s.id_bien = OLD.id_bien AND s.cantidad_disponible <> 0) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_bien_con_existencias',
      MESSAGE = format('%s tiene existencias: su método de valuación y su control de inventario solo se cambian '
        || 'cuando el saldo es cero.', OLD.nombre);
  END IF;

  -- Lo que se valoraba a la referencia anterior conserva ese costo.
  IF NEW.costo_referencia IS DISTINCT FROM OLD.costo_referencia THEN
    UPDATE inventario.movimiento_detalle md
       SET costo_total = round(md.cantidad * COALESCE(OLD.costo_referencia, 0), 2)
     WHERE md.id_bien = OLD.id_bien AND md.costo_total IS NULL AND md.costo_unitario IS NULL AND md.id_transaccion IS NULL
       AND inventario.fn_signo_movimiento(md.tipo_movimiento, md.id_espacio_entrada, md.id_espacio_salida, md.estado_registro) <> 0
       AND NOT EXISTS (SELECT 1 FROM inventario.bien_lote l WHERE l.id_lote = md.id_lote
                        AND COALESCE(l.costo_compra_unitario, l.precio_compra_unitario) IS NOT NULL);
    UPDATE inventario.bien_lote l SET costo_compra_unitario = COALESCE(OLD.costo_referencia, 0)
     WHERE l.id_bien = OLD.id_bien AND l.costo_compra_unitario IS NULL AND l.precio_compra_unitario IS NULL;
  END IF;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS trg_bien_antes ON inventario.bien;
CREATE TRIGGER trg_bien_antes BEFORE UPDATE ON inventario.bien
  FOR EACH ROW EXECUTE FUNCTION inventario.fn_bien_antes();
DROP TRIGGER IF EXISTS trg_movimiento_antes ON inventario.movimiento_detalle;
CREATE TRIGGER trg_movimiento_antes BEFORE INSERT OR UPDATE OR DELETE ON inventario.movimiento_detalle
  FOR EACH ROW EXECUTE FUNCTION inventario.fn_movimiento_antes();
DROP TRIGGER IF EXISTS trg_movimiento_despues ON inventario.movimiento_detalle;
CREATE TRIGGER trg_movimiento_despues AFTER INSERT OR UPDATE OR DELETE ON inventario.movimiento_detalle
  FOR EACH ROW EXECUTE FUNCTION inventario.fn_movimiento_despues();
DROP TRIGGER IF EXISTS trg_lote_antes ON inventario.bien_lote;
CREATE TRIGGER trg_lote_antes BEFORE INSERT OR UPDATE OR DELETE ON inventario.bien_lote
  FOR EACH ROW EXECUTE FUNCTION inventario.fn_lote_antes();
DROP TRIGGER IF EXISTS trg_lote_despues ON inventario.bien_lote;
CREATE TRIGGER trg_lote_despues AFTER UPDATE OF cantidad_compra, estado_registro, id_bien ON inventario.bien_lote
  FOR EACH ROW EXECUTE FUNCTION inventario.fn_lote_despues();

COMMIT;
