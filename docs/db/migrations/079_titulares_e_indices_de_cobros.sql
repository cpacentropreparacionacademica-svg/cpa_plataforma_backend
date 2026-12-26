-- 079_titulares_e_indices_de_cobros.sql
-- Propósito:
--   * Una cuenta por cobrar, por pagar o de prepago que ya tiene movimientos no cambia de titular:
--     su saldo quedaría a nombre de otra persona sin ningún asiento que lo explique.
--   * Índices para ir de un asiento a su documento: el estado de cuenta de un alumno lo busca una
--     vez por movimiento.
-- Datos: no cambia ninguno.
-- Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(
  ARRAY['contabilidad.cuenta_asignacion', 'contabilidad.declaracion_evento', 'contabilidad.pago_tutor'], 'SHARE ROW EXCLUSIVE');

CREATE INDEX IF NOT EXISTS ix_declaracion_evento_transaccion ON contabilidad.declaracion_evento (id_transaccion)
  WHERE id_transaccion IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_pago_tutor_devengo ON contabilidad.pago_tutor (id_transaccion_devengo)
  WHERE id_transaccion_devengo IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_pago_tutor_pago ON contabilidad.pago_tutor (id_transaccion_pago)
  WHERE id_transaccion_pago IS NOT NULL;

CREATE OR REPLACE FUNCTION contabilidad.fn_titular_estable()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  c_auxiliares constant text[] := ARRAY['ESTUDIANTE_CXC', 'ESTUDIANTE_A_FAVOR', 'ESTUDIANTE_PAQUETE_DIFERIDO', 'TUTOR_CXC', 'TUTOR_CXP'];
  v_cambia boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (OLD.id_cuenta, OLD.entidad_tipo, OLD.id_persona_estudiante, OLD.id_persona_tutor)
       IS NOT DISTINCT FROM (NEW.id_cuenta, NEW.entidad_tipo, NEW.id_persona_estudiante, NEW.id_persona_tutor) THEN
      RETURN NEW;
    END IF;
    v_cambia := OLD.entidad_tipo = ANY (c_auxiliares)
      AND EXISTS (SELECT 1 FROM contabilidad.transaccion_movimiento_cuenta m WHERE m.id_cuenta = OLD.id_cuenta);
  END IF;
  -- Tampoco se le agrega un segundo titular.
  IF v_cambia IS NOT TRUE AND NEW.entidad_tipo = ANY (c_auxiliares) THEN
    v_cambia := EXISTS (
        SELECT 1 FROM contabilidad.cuenta_asignacion a
         WHERE a.id_cuenta = NEW.id_cuenta AND a.id_cuenta_asignacion <> NEW.id_cuenta_asignacion AND a.entidad_tipo = ANY (c_auxiliares)
           AND (a.entidad_tipo, a.id_persona_estudiante, a.id_persona_tutor)
               IS DISTINCT FROM (NEW.entidad_tipo, NEW.id_persona_estudiante, NEW.id_persona_tutor))
      AND EXISTS (SELECT 1 FROM contabilidad.transaccion_movimiento_cuenta m WHERE m.id_cuenta = NEW.id_cuenta);
  END IF;
  IF v_cambia THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_titular_estable',
      MESSAGE = 'Esta cuenta ya tiene movimientos: no cambia de titular. Corrígelo con un asiento.';
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_titular_estable BEFORE INSERT OR UPDATE ON contabilidad.cuenta_asignacion
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_titular_estable();

-- Sin movimientos sí se corrige; el prepago en cero que se le abrió sigue a su titular.
CREATE OR REPLACE FUNCTION contabilidad.fn_prepago_sigue_al_titular()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  UPDATE contabilidad.prepago_sin_horas SET id_estudiante = NEW.id_persona_estudiante
   WHERE id_cuenta = NEW.id_cuenta AND importe = 0 AND id_estudiante <> NEW.id_persona_estudiante;
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_prepago_sigue_al_titular AFTER UPDATE OF id_persona_estudiante ON contabilidad.cuenta_asignacion
  FOR EACH ROW WHEN (NEW.entidad_tipo = 'ESTUDIANTE_PAQUETE_DIFERIDO' AND NEW.id_persona_estudiante IS NOT NULL)
  EXECUTE FUNCTION contabilidad.fn_prepago_sigue_al_titular();
