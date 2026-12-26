-- 077_cierre_con_declaraciones.sql
-- Propósito:
--   Que un mes no se cierre olvidando cobros sin revisar.
--   * Con declaraciones observadas no se cierra: el tutor tiene que corregirlas, y con el mes
--     cerrado ya no podría. Cuentan igual las clases cerradas antes de activar los cobros que el
--     tutor todavía no reenvió.
--   * Con declaraciones por confirmar se cierra solo dejando un motivo. Quedan en la bandeja y se
--     asientan después con otra fecha contable.
--   * Los paquetes vendidos y sin confirmar cuentan igual. Los observados también piden solo el
--     motivo: corregir cómo se pagó no escribe en el mes, así que cerrarlo no los deja atrapados.
-- Datos: no cambia ninguno. Los periodos ya cerrados quedan como están.
-- Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.periodo_contable'], 'ACCESS EXCLUSIVE');

ALTER TABLE contabilidad.periodo_contable
  ADD COLUMN IF NOT EXISTS motivo_pendientes varchar(200),
  ADD COLUMN IF NOT EXISTS pendientes_al_cerrar integer;
COMMENT ON COLUMN contabilidad.periodo_contable.pendientes_al_cerrar IS
  'Declaraciones y paquetes por confirmar que quedaban en el último cierre. Nulo: ninguno.';

CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_declaraciones_resueltas()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_observadas integer;
  v_pendientes integer;
BEGIN
  SELECT COUNT(*) FILTER (WHERE estado = 'OBSERVADA'), COUNT(*) FILTER (WHERE estado = 'POR_CONFIRMAR')
    INTO v_observadas, v_pendientes
    FROM contabilidad.declaracion_cobro WHERE fecha BETWEEN NEW.fecha_inicio AND NEW.fecha_fin;
  v_observadas := v_observadas + (SELECT COUNT(*) FROM contabilidad.v_clase_sin_declarar
    WHERE fecha BETWEEN NEW.fecha_inicio AND NEW.fecha_fin);
  v_pendientes := v_pendientes + (SELECT COUNT(*) FROM contabilidad.paquete_alumno
    WHERE estado IN ('POR_CONFIRMAR', 'OBSERVADO') AND fecha_venta BETWEEN NEW.fecha_inicio AND NEW.fecha_fin);
  IF v_observadas > 0 THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_declaraciones_pendientes',
      MESSAGE = format('El periodo %s tiene %s cobro(s) observado(s) que el tutor todavía no corrigió.', NEW.codigo, v_observadas);
  END IF;
  IF v_pendientes > 0 AND length(btrim(COALESCE(NEW.motivo_pendientes, ''))) < 3 THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_declaraciones_pendientes',
      MESSAGE = format('El periodo %s tiene %s cobro(s) por confirmar. Confírmalos o escribe por qué se cierra sin ellos.', NEW.codigo, v_pendientes);
  END IF;
  NEW.pendientes_al_cerrar := NULLIF(v_pendientes, 0);
  IF v_pendientes = 0 THEN NEW.motivo_pendientes := NULL; END IF;
  RETURN NEW;
END $fn$;
-- El nombre importa: corre después de `trg_periodo_contable_transicion`, que toma el mes en exclusiva.
CREATE OR REPLACE TRIGGER trg_periodo_declaraciones BEFORE UPDATE ON contabilidad.periodo_contable
  FOR EACH ROW WHEN (NEW.estado = 'CERRADO' AND OLD.estado IS DISTINCT FROM NEW.estado)
  EXECUTE FUNCTION contabilidad.fn_exigir_declaraciones_resueltas();
