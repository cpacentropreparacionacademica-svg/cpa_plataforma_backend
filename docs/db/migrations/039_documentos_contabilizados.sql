-- 039_documentos_contabilizados.sql
-- Propósito:
--   1. Una venta contabilizada no se edita: se anula con un documento inverso.
--   2. La anulación queda registrada en la propia venta (quién, cuándo, por qué y con
--      qué asiento), y es trazable en ambos sentidos.
--   3. El total de cada línea de venta se redondea a centavos, como la cabecera y el asiento.
--   4. Un alumno no puede tener dos ventas vigentes por la misma clase.
--   5. Una clase con una venta vigente no se anula por separado: se anula la venta.
--
-- Datos: las ventas existentes quedan como CONTABILIZADO. No se corrige ninguna: las que
-- ya fueron revertidas sin completar su anulación se listan en
-- docs/db/diagnostico-ventas-tienda-cuentas.sql y se completan con
-- POST /api/contabilidad/venta/:id/anular.

BEGIN;

ALTER TABLE contabilidad.transaccion_venta
  ADD COLUMN IF NOT EXISTS estado_documento varchar(15) NOT NULL DEFAULT 'CONTABILIZADO',
  ADD COLUMN IF NOT EXISTS id_transaccion_anulacion bigint,
  ADD COLUMN IF NOT EXISTS motivo_anulacion text,
  ADD COLUMN IF NOT EXISTS fecha_anulacion timestamptz,
  ADD COLUMN IF NOT EXISTS id_usuario_anulacion bigint;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_transaccion_venta_estado_documento') THEN
    ALTER TABLE contabilidad.transaccion_venta
      ADD CONSTRAINT ck_transaccion_venta_estado_documento
        CHECK (estado_documento IN ('CONTABILIZADO', 'ANULADO')),
      ADD CONSTRAINT ck_transaccion_venta_anulacion_auditada
        CHECK (estado_documento <> 'ANULADO' OR (
          id_transaccion_anulacion IS NOT NULL AND fecha_anulacion IS NOT NULL
          AND btrim(COALESCE(motivo_anulacion, '')) <> '')),
      ADD CONSTRAINT transaccion_venta_id_transaccion_anulacion_fkey
        FOREIGN KEY (id_transaccion_anulacion) REFERENCES contabilidad.transaccion (id_transaccion);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS ix_transaccion_venta_clase
  ON contabilidad.transaccion_venta (id_clase_por_hora) WHERE id_clase_por_hora IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_venta_clase_registro_transaccion
  ON contabilidad.venta_clase_registro (id_transaccion) WHERE id_transaccion IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Documentos inmutables
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION contabilidad.fn_transaccion_contabilizada(p_id bigint)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad' AS $fn$
  SELECT EXISTS (SELECT 1 FROM contabilidad.transaccion_movimiento_cuenta m WHERE m.id_transaccion = p_id);
$fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_proteger_documento_contabilizado()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad' AS $fn$
DECLARE
  c_auditoria constant text[] := ARRAY['fecha_modificacion', 'id_usuario_modificacion', 'version_registro'];
  c_anulacion constant text[] := ARRAY['estado_registro', 'estado_documento', 'estado_proceso',
    'id_transaccion_anulacion', 'motivo_anulacion', 'fecha_anulacion', 'id_usuario_anulacion'];
  v_antes jsonb := to_jsonb(OLD) - c_auditoria;
  v_despues jsonb;
BEGIN
  IF NOT contabilidad.fn_transaccion_contabilizada(OLD.id_transaccion) THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    v_despues := to_jsonb(NEW) - c_auditoria;
    IF v_despues = v_antes THEN RETURN NEW; END IF;

    -- Única modificación admitida: pasar a anulado cuando ya existe el asiento inverso.
    IF (v_despues - c_anulacion) = (v_antes - c_anulacion)
       AND lower(COALESCE(OLD.estado_registro, 'activo')) = 'activo'
       AND lower(COALESCE(NEW.estado_registro, 'activo')) = 'inactivo'
       AND EXISTS (SELECT 1 FROM contabilidad.transaccion r
                    WHERE r.id_transaccion_revertida = OLD.id_transaccion
                      AND lower(COALESCE(r.estado_registro, 'activo')) = 'activo') THEN
      RETURN NEW;
    END IF;
  END IF;

  RAISE EXCEPTION USING
    ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
    MESSAGE = 'El documento ya está contabilizado y no se edita ni se elimina. Anúlalo y registra uno nuevo.';
END $fn$;

DROP TRIGGER IF EXISTS trg_proteger_documento_contabilizado ON contabilidad.transaccion_venta;
CREATE TRIGGER trg_proteger_documento_contabilizado BEFORE UPDATE OR DELETE ON contabilidad.transaccion_venta
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_proteger_documento_contabilizado();
DROP TRIGGER IF EXISTS trg_proteger_documento_contabilizado ON contabilidad.transaccion_detalle_venta;
CREATE TRIGGER trg_proteger_documento_contabilizado BEFORE UPDATE OR DELETE ON contabilidad.transaccion_detalle_venta
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_proteger_documento_contabilizado();
DROP TRIGGER IF EXISTS trg_proteger_documento_contabilizado ON contabilidad.transaccion_detalle_costo;
CREATE TRIGGER trg_proteger_documento_contabilizado BEFORE UPDATE OR DELETE ON contabilidad.transaccion_detalle_costo
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_proteger_documento_contabilizado();
DROP TRIGGER IF EXISTS trg_proteger_documento_contabilizado ON contabilidad.venta_clase_registro;
CREATE TRIGGER trg_proteger_documento_contabilizado BEFORE UPDATE OR DELETE ON contabilidad.venta_clase_registro
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_proteger_documento_contabilizado();

-- ---------------------------------------------------------------------------
-- Totales de línea en centavos
-- ---------------------------------------------------------------------------
-- Con seis decimales, 1,5 × 3,33 daba 4,995 en la línea y 5,00 en la cabecera y el libro.
CREATE OR REPLACE FUNCTION contabilidad.fn_calcular_transaccion_detalle_venta_totales()
RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  bruto numeric := round(COALESCE(NEW.cantidad, 0) * COALESCE(NEW.precio_unitario, 0), 2);
  c_importes constant text[] := ARRAY['cantidad', 'precio_unitario', 'porcentaje_descuento', 'monto_descuento',
    'monto_recargo', 'porcentaje_impuesto', 'monto_impuesto', 'monto_subtotal', 'monto_total'];
BEGIN
  -- Anular una línea antigua (con fracciones de centavo) no debe recalcularla: eso la
  -- alteraría y la regla de documento contabilizado rechazaría la anulación.
  IF TG_OP = 'UPDATE' AND NOT EXISTS (
       SELECT 1 FROM unnest(c_importes) c WHERE to_jsonb(NEW) -> c IS DISTINCT FROM to_jsonb(OLD) -> c) THEN
    RETURN NEW;
  END IF;
  NEW.monto_descuento := round(GREATEST(COALESCE(NEW.monto_descuento, 0),
                                        bruto * COALESCE(NEW.porcentaje_descuento, 0) / 100), 2);
  NEW.monto_recargo := round(GREATEST(COALESCE(NEW.monto_recargo, 0), 0), 2);
  NEW.monto_subtotal := GREATEST(bruto - NEW.monto_descuento + NEW.monto_recargo, 0);
  NEW.monto_impuesto := round(CASE WHEN COALESCE(NEW.monto_impuesto, 0) > 0 THEN NEW.monto_impuesto
                                   ELSE NEW.monto_subtotal * COALESCE(NEW.porcentaje_impuesto, 0) / 100 END, 2);
  NEW.monto_total := NEW.monto_subtotal + NEW.monto_impuesto;
  RETURN NEW;
END $fn$;

-- ---------------------------------------------------------------------------
-- Una venta vigente por alumno y clase
-- ---------------------------------------------------------------------------
-- No es un índice único porque pueden existir cobros duplicados anteriores a esta regla,
-- y la migración no debe fallar ni decidir cuál sobra. El bloqueo de la clase ordena los
-- envíos simultáneos.
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_clase_sin_cobrar()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad', 'servicios_educativos' AS $fn$
DECLARE
  v_alumno bigint;
  v_previa bigint;
BEGIN
  SELECT c.id_estudiante INTO v_alumno
    FROM servicios_educativos.clase_por_hora c
   WHERE c.id_clase = NEW.id_clase_por_hora
     FOR NO KEY UPDATE;

  SELECT v.id_transaccion INTO v_previa
    FROM contabilidad.transaccion_venta v
   WHERE v.id_clase_por_hora = NEW.id_clase_por_hora
     AND v.id_transaccion <> NEW.id_transaccion
     AND COALESCE(v.id_cliente, v_alumno) = COALESCE(NEW.id_cliente, v_alumno)
     AND v.estado_documento = 'CONTABILIZADO'
     AND lower(COALESCE(v.estado_registro, 'activo')) = 'activo'
     AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = v.id_transaccion)
   LIMIT 1;

  IF v_previa IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505', CONSTRAINT = 'ux_venta_vigente_por_clase', COLUMN = 'id_clase_por_hora',
      MESSAGE = format('La clase %s ya fue cobrada a este alumno en la venta %s. '
        || 'Si hay un error, anula esa venta antes de registrar otra.', NEW.id_clase_por_hora, v_previa);
  END IF;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS trg_clase_sin_cobrar ON contabilidad.transaccion_venta;
CREATE TRIGGER trg_clase_sin_cobrar BEFORE INSERT ON contabilidad.transaccion_venta
  FOR EACH ROW WHEN (NEW.id_clase_por_hora IS NOT NULL)
  EXECUTE FUNCTION contabilidad.fn_exigir_clase_sin_cobrar();

-- ---------------------------------------------------------------------------
-- Clase cobrada
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION servicios_educativos.fn_impedir_anular_clase_cobrada()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad' AS $fn$
DECLARE
  v_venta bigint;
BEGIN
  SELECT v.id_transaccion INTO v_venta
    FROM contabilidad.transaccion_venta v
   WHERE v.id_clase_por_hora = NEW.id_clase AND v.estado_documento = 'CONTABILIZADO'
     AND lower(COALESCE(v.estado_registro, 'activo')) = 'activo'
     AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = v.id_transaccion)
   LIMIT 1;
  IF v_venta IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_clase_cobrada',
      MESSAGE = format('La clase %s está cobrada en la venta %s. Anula la venta y la clase se anula con ella.',
                       NEW.id_clase, v_venta);
  END IF;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS trg_impedir_anular_clase_cobrada ON servicios_educativos.clase_por_hora;
CREATE TRIGGER trg_impedir_anular_clase_cobrada BEFORE UPDATE ON servicios_educativos.clase_por_hora
  FOR EACH ROW WHEN (
    (NEW.estado_operativo = 'ANULADA' AND OLD.estado_operativo <> 'ANULADA')
    OR (lower(COALESCE(NEW.estado_registro, 'activo')) <> 'activo' AND lower(COALESCE(OLD.estado_registro, 'activo')) = 'activo'))
  EXECUTE FUNCTION servicios_educativos.fn_impedir_anular_clase_cobrada();

COMMIT;
