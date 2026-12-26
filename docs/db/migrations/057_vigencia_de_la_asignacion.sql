-- 057_vigencia_de_la_asignacion.sql
-- Propósito:
--   `tutor_estudiante.vigente_hasta` pasa a ser el día DESDE el que la asignación ya no vale:
--   ponerle la fecha de hoy la termina en ese momento. Antes valía hasta el final de ese día.
--
--   Terminada una asignación se puede volver a asignar al mismo estudiante: lo que no puede
--   haber son dos activas que se crucen en el tiempo. Antes la terminada seguía ocupando el lugar.
--
-- Datos: no modifica filas. Toda pareja activa ya era única, así que ninguna incumple la regla
-- nueva. Avisa de las que tenían fin de hoy en adelante: terminan un día antes de lo que se
-- entendía. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.tutor_estudiante'], 'ACCESS EXCLUSIVE');

COMMENT ON COLUMN servicios_educativos.tutor_estudiante.vigente_hasta IS
  'Primer día en que ya no vale. Hoy = termina ahora. Vacío = sin fin.';

CREATE OR REPLACE FUNCTION servicios_educativos.fn_asignacion_sin_cruces()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  IF NEW.vigente_hasta < NEW.vigente_desde THEN RETURN NEW; END IF; -- Lo rechaza su CHECK.
  -- Dos altas simultáneas de la misma pareja esperan una a la otra.
  PERFORM pg_advisory_xact_lock(hashtextextended(format('cpa.asignacion:%s/%s', NEW.id_tutor, NEW.id_estudiante), 0));
  IF EXISTS (
    SELECT 1 FROM servicios_educativos.tutor_estudiante o
     WHERE o.id_tutor = NEW.id_tutor AND o.id_estudiante = NEW.id_estudiante
       AND o.id_tutor_estudiante <> NEW.id_tutor_estudiante AND LOWER(COALESCE(o.estado_registro, 'activo')) = 'activo'
       AND daterange(o.vigente_desde, o.vigente_hasta) && daterange(NEW.vigente_desde, NEW.vigente_hasta)) THEN
    RAISE EXCEPTION USING ERRCODE = '23505', DETAIL = 'Key (id_estudiante)=() already exists.',
      MESSAGE = 'Este tutor ya tiene asignado a ese estudiante en esas fechas.';
  END IF;
  RETURN NEW;
END $fn$;

DROP INDEX IF EXISTS servicios_educativos.uq_tutor_estudiante_activo;
CREATE INDEX IF NOT EXISTS ix_tutor_estudiante_pareja ON servicios_educativos.tutor_estudiante (id_tutor, id_estudiante);
CREATE OR REPLACE TRIGGER trg_asignacion_sin_cruces
  BEFORE INSERT OR UPDATE OF id_tutor, id_estudiante, vigente_desde, vigente_hasta, estado_registro
  ON servicios_educativos.tutor_estudiante FOR EACH ROW
  WHEN (LOWER(COALESCE(NEW.estado_registro, 'activo')) = 'activo')
  EXECUTE FUNCTION servicios_educativos.fn_asignacion_sin_cruces();

DO $do$
DECLARE
  v_filas text;
BEGIN
  SELECT string_agg(id_tutor_estudiante::text, ', ' ORDER BY id_tutor_estudiante) INTO v_filas
    FROM servicios_educativos.tutor_estudiante
   WHERE LOWER(COALESCE(estado_registro, 'activo')) = 'activo'
     AND vigente_hasta >= (now() AT TIME ZONE 'America/La_Paz')::date;
  IF v_filas IS NOT NULL THEN
    RAISE WARNING 'Asignaciones tutor-estudiante con fecha de fin de hoy en adelante: ahora terminan al empezar ese día. Revisa las número %.', v_filas;
  END IF;
END $do$;
