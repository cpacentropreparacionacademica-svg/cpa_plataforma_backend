-- 092_deudas_con_asiento.sql
-- Propósito:
--   Una deuda del centro dice de dónde sale, y según eso genera su asiento; cada cuota separa
--   capital, interés y cargos, y baja lo que se debe.
--
-- Reglas:
--   * PRESTAMO y COMPRA_CREDITO exigen asiento. SALDO_APERTURA ya está en el balance de apertura y
--     no se contabiliza otra vez. REGULARIZADA: la revisó el contador (094).
--   * Las cuentas quedan fijadas en la deuda: cambiar la configuración después no parte su saldo.
--   * No se puede pagar más capital que el saldo, tampoco con dos cuotas a la vez.
--   * Lo contabilizado no se edita: se anula.
--
-- Datos: las deudas y cuotas anteriores quedan sin motivo, y 094 las lista para el contador. Repetible.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.cuenta', 'contabilidad.transaccion', 'deuda.deuda', 'deuda.pago'], 'ACCESS EXCLUSIVE');

ALTER TABLE deuda.deuda
  ADD COLUMN IF NOT EXISTS numero varchar(20) CONSTRAINT deuda_numero_key UNIQUE
    CONSTRAINT ck_deuda_numero CHECK (numero ~ '^DE-[0-9]{4}-[0-9]{4,}$'),
  ADD COLUMN IF NOT EXISTS motivo varchar(20)
    CONSTRAINT ck_deuda_motivo CHECK (motivo IN ('PRESTAMO', 'COMPRA_CREDITO', 'SALDO_APERTURA', 'REGULARIZADA')),
  ADD COLUMN IF NOT EXISTS id_cuenta_pasivo bigint REFERENCES contabilidad.cuenta (id_cuenta),
  ADD COLUMN IF NOT EXISTS id_cuenta_amortizacion bigint REFERENCES contabilidad.cuenta (id_cuenta),
  ADD COLUMN IF NOT EXISTS id_transaccion bigint CONSTRAINT deuda_id_transaccion_key UNIQUE
    REFERENCES contabilidad.transaccion (id_transaccion),
  ADD COLUMN IF NOT EXISTS estado varchar(10) NOT NULL DEFAULT 'VIGENTE'
    CONSTRAINT ck_deuda_estado CHECK (estado IN ('VIGENTE', 'ANULADO')),
  ADD COLUMN IF NOT EXISTS id_transaccion_anulacion bigint REFERENCES contabilidad.transaccion (id_transaccion),
  ADD COLUMN IF NOT EXISTS motivo_anulacion text,
  ADD COLUMN IF NOT EXISTS anulado_en timestamptz,
  ADD COLUMN IF NOT EXISTS anulado_por bigint REFERENCES persona.persona (id_persona);
COMMENT ON COLUMN deuda.deuda.motivo IS 'De dónde sale la deuda. Vacío: anterior a esta regla y sin revisar por el contador.';

ALTER TABLE deuda.pago
  ADD COLUMN IF NOT EXISTS numero varchar(20) CONSTRAINT pago_numero_key UNIQUE
    CONSTRAINT ck_pago_numero CHECK (numero ~ '^CU-[0-9]{4}-[0-9]{4,}$'),
  ADD COLUMN IF NOT EXISTS medio varchar(10) CONSTRAINT ck_pago_medio CHECK (medio IN ('EFECTIVO', 'BANCO')),
  ADD COLUMN IF NOT EXISTS id_transaccion bigint CONSTRAINT pago_id_transaccion_key UNIQUE
    REFERENCES contabilidad.transaccion (id_transaccion),
  ADD COLUMN IF NOT EXISTS estado varchar(10) NOT NULL DEFAULT 'VIGENTE'
    CONSTRAINT ck_pago_estado CHECK (estado IN ('VIGENTE', 'ANULADO')),
  ADD COLUMN IF NOT EXISTS id_transaccion_anulacion bigint REFERENCES contabilidad.transaccion (id_transaccion),
  ADD COLUMN IF NOT EXISTS motivo_anulacion text,
  ADD COLUMN IF NOT EXISTS anulado_en timestamptz,
  ADD COLUMN IF NOT EXISTS anulado_por bigint REFERENCES persona.persona (id_persona);
CREATE INDEX IF NOT EXISTS ix_pago_deuda ON deuda.pago (id_deuda);

DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_deuda_con_asiento') THEN
    ALTER TABLE deuda.deuda ADD CONSTRAINT ck_deuda_con_asiento CHECK (
      (motivo IS NULL AND id_transaccion IS NULL)
      OR (motivo IS NOT NULL AND id_cuenta_pasivo IS NOT NULL AND id_cuenta_amortizacion IS NOT NULL
          AND (id_transaccion IS NOT NULL) = (motivo IN ('PRESTAMO', 'COMPRA_CREDITO'))));
    ALTER TABLE deuda.deuda ADD CONSTRAINT ck_deuda_anulacion CHECK (
      (estado = 'ANULADO') = (motivo_anulacion IS NOT NULL AND anulado_en IS NOT NULL));
  END IF;
END $do$;

CREATE OR REPLACE VIEW deuda.v_deuda_saldo AS
SELECT d.id_deuda, d.id_proveedor, COALESCE(p.capital, 0) AS capital_pagado, COALESCE(p.cuotas, 0)::int AS cuotas, p.ultimo,
       CASE WHEN d.estado = 'VIGENTE' THEN d.monto_inicial - COALESCE(p.capital, 0) ELSE 0 END AS saldo
  FROM deuda.deuda d
  LEFT JOIN LATERAL (SELECT SUM(capital_amortizado) AS capital, COUNT(*) AS cuotas, MAX(fecha_pago) AS ultimo
                       FROM deuda.pago WHERE id_deuda = d.id_deuda AND estado = 'VIGENTE') p ON true;
COMMENT ON VIEW deuda.v_deuda_saldo IS 'Cuánto queda de cada deuda del centro. Las cuotas anuladas no cuentan.';

CREATE OR REPLACE FUNCTION deuda.fn_proteger_deuda()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  c_libres constant text[] := ARRAY['observaciones', 'tasa_anual', 'tipo_tasa', 'capitalizacion', 'plazo_meses', 'seguro_desgravamen_fijo',
    'seguro_desgravamen_variable', 'tipo_calculo_cuotas', 'frecuencia_cuotas', 'tipo_pago', 'tipo_primer_pago', 'anualidad_acordada',
    'fecha_modificacion', 'version_registro'];
  c_anulacion constant text[] := ARRAY['estado', 'id_transaccion_anulacion', 'motivo_anulacion', 'anulado_en', 'anulado_por'];
  c_revision constant text[] := ARRAY['motivo', 'id_cuenta_pasivo', 'id_cuenta_amortizacion'];
  v_antes jsonb := to_jsonb(OLD);
  v_despues jsonb;
BEGIN
  IF OLD.motivo IS NULL THEN RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END; END IF;
  IF TG_OP = 'UPDATE' THEN
    v_despues := to_jsonb(NEW) - c_libres;
    v_antes := v_antes - c_libres;
    IF v_despues = v_antes
       OR (OLD.estado = 'VIGENTE' AND NEW.estado = 'ANULADO' AND v_despues - c_anulacion = v_antes - c_anulacion)
       -- El contador deshace su revisión de una deuda anterior.
       OR (OLD.motivo = 'REGULARIZADA' AND NEW.motivo IS NULL AND v_despues - c_revision = v_antes - c_revision) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
    MESSAGE = 'Esta deuda ya está en contabilidad: su monto, su fecha y a quién se le debe no se cambian. Anúlala y regístrala de nuevo.';
END $fn$;
CREATE OR REPLACE TRIGGER trg_documento_deuda BEFORE UPDATE OR DELETE ON deuda.deuda
  FOR EACH ROW EXECUTE FUNCTION deuda.fn_proteger_deuda();

CREATE OR REPLACE FUNCTION deuda.fn_proteger_pago()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  c_libres constant text[] := ARRAY['observaciones', 'fecha_modificacion', 'version_registro'];
  c_anulacion constant text[] := ARRAY['estado', 'id_transaccion_anulacion', 'motivo_anulacion', 'anulado_en', 'anulado_por'];
  v_deuda record;
  v_saldo numeric;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.id_transaccion IS NOT NULL THEN
    IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - c_libres = to_jsonb(OLD) - c_libres
         OR (OLD.estado = 'VIGENTE' AND NEW.estado = 'ANULADO'
             AND to_jsonb(NEW) - c_libres - c_anulacion = to_jsonb(OLD) - c_libres - c_anulacion)) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
      MESSAGE = 'Esta cuota ya está en contabilidad: no se edita ni se elimina. Anúlala y regístrala de nuevo.';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.id_deuda, COALESCE(NEW.capital_amortizado, 0), NEW.id_transaccion)
       IS NOT DISTINCT FROM (OLD.id_deuda, COALESCE(OLD.capital_amortizado, 0), OLD.id_transaccion) THEN
    RETURN NEW;
  END IF;

  -- Dos cuotas a la vez: la segunda espera y encuentra este saldo.
  SELECT d.motivo, d.estado INTO v_deuda FROM deuda.deuda d WHERE d.id_deuda = NEW.id_deuda FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF v_deuda.estado = 'ANULADO' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_deuda_anulada', COLUMN = 'id_deuda',
      MESSAGE = 'Esa deuda está anulada: no recibe cuotas.';
  END IF;
  IF TG_OP = 'INSERT' AND v_deuda.motivo IS NOT NULL AND NEW.id_transaccion IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cuota_con_asiento', COLUMN = 'id_deuda',
      MESSAGE = 'Registra la cuota en «Pagar una cuota»: así también queda en contabilidad.';
  END IF;
  SELECT s.saldo + CASE WHEN TG_OP = 'UPDATE' AND NEW.id_deuda = OLD.id_deuda THEN COALESCE(OLD.capital_amortizado, 0) ELSE 0 END
    INTO v_saldo FROM deuda.v_deuda_saldo s WHERE s.id_deuda = NEW.id_deuda;
  IF COALESCE(NEW.capital_amortizado, 0) > GREATEST(v_saldo, 0) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_cuota_mayor_al_saldo', COLUMN = 'capital_amortizado',
      MESSAGE = format('Solo se deben Bs %s. Revisa cuánto de la cuota baja la deuda.', v_saldo);
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_documento_pago BEFORE INSERT OR UPDATE OR DELETE ON deuda.pago
  FOR EACH ROW EXECUTE FUNCTION deuda.fn_proteger_pago();

CREATE OR REPLACE TRIGGER trg_impedir_vaciado BEFORE TRUNCATE ON deuda.deuda
  FOR EACH STATEMENT EXECUTE FUNCTION contabilidad.fn_impedir_vaciado();
CREATE OR REPLACE TRIGGER trg_impedir_vaciado BEFORE TRUNCATE ON deuda.pago
  FOR EACH STATEMENT EXECUTE FUNCTION contabilidad.fn_impedir_vaciado();
