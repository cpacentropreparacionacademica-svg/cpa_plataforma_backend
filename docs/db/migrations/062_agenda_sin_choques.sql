-- 062_agenda_sin_choques.sql
-- Propósito:
--   Que la BASE impida que un tutor, un aula o un alumno estén en dos clases a la vez, sin
--   importar desde dónde se escriba ni cuántas personas reserven en el mismo instante.
--
-- Cómo funciona:
--   `agenda_ocupacion` tiene una fila por recurso ocupado y la llenan triggers de `cita`,
--   `cita_estudiante` y `clase_curso` (los cursos ocupan a su tutor y su aula). Una sola
--   restricción de exclusión cubre los tres orígenes. Los intervalos son [inicio, fin):
--   terminar a las 16:00 y empezar a las 16:00 no es choque. Lo cancelado no ocupa.
--
-- Datos anteriores:
--   Las clases de curso que ya chocaban entre sí NO detienen la migración ni se modifican.
--   Quedan con llave 0: no chocan entre ellas, pero sí con todo lo nuevo. Se informan en
--   `agenda_choque_previo`, junto con los choques entre clases por hora ya registradas.
--   Al cambiar de horario una de ellas, pasa a cumplir la regla como cualquier otra.
--
--   Las clases por hora sin cita (el parte y la ruta antigua) no llenan `agenda_ocupacion`: una
--   clase de grupo se anotaba como varias filas a la misma hora. Entre ellas nada cambia, pero
--   una cita no se pone encima (`fn_ocupacion_externa`), ni ellas encima de una cita (064).
--
--   Un alumno inscrito en un curso no se agenda a la hora de una clase del curso. Al revés no se
--   impide: la cita de un alumno no debe frenar la clase de todo un grupo.
-- Idempotente.

-- Nadie agrega una clase entre la lectura de lo que ya existe y la activación de la regla.
SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.clase_por_hora', 'servicios_educativos.clase_curso'],
  'SHARE ROW EXCLUSIVE');

CREATE TABLE IF NOT EXISTS servicios_educativos.agenda_ocupacion (
  id_ocupacion bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tipo         varchar(10) NOT NULL CHECK (tipo IN ('TUTOR', 'AULA', 'ALUMNO')),
  id_recurso   bigint NOT NULL,
  periodo      tsrange NOT NULL CHECK (NOT isempty(periodo)),
  origen       varchar(10) NOT NULL CHECK (origen IN ('CITA', 'CURSO')),
  id_origen    bigint NOT NULL,
  llave        bigint NOT NULL CHECK (llave >= 0)
);
COMMENT ON TABLE servicios_educativos.agenda_ocupacion IS
  'Quién está ocupado y cuándo. Se deriva de citas y clases de curso: no se escribe a mano.';
COMMENT ON COLUMN servicios_educativos.agenda_ocupacion.llave IS
  'Dos filas chocan solo si su llave es distinta. 0 = ya chocaba antes de existir esta regla.';
CREATE SEQUENCE IF NOT EXISTS servicios_educativos.agenda_ocupacion_llave_seq
  OWNED BY servicios_educativos.agenda_ocupacion.llave;
ALTER TABLE servicios_educativos.agenda_ocupacion
  ALTER COLUMN llave SET DEFAULT nextval('servicios_educativos.agenda_ocupacion_llave_seq');
CREATE INDEX IF NOT EXISTS ix_agenda_ocupacion_origen ON servicios_educativos.agenda_ocupacion (origen, id_origen);
CREATE INDEX IF NOT EXISTS ix_agenda_ocupacion_dia ON servicios_educativos.agenda_ocupacion ((lower(periodo)::date), tipo);

CREATE TABLE IF NOT EXISTS servicios_educativos.agenda_choque_previo (
  id_choque_previo bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tipo             varchar(10) NOT NULL,
  id_recurso       bigint NOT NULL,
  origen_a         varchar(15) NOT NULL,
  id_a             bigint NOT NULL,
  periodo_a        tsrange NOT NULL,
  origen_b         varchar(15) NOT NULL,
  id_b             bigint NOT NULL,
  periodo_b        tsrange NOT NULL,
  fecha_registro   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tipo, id_recurso, origen_a, id_a, origen_b, id_b)
);
COMMENT ON TABLE servicios_educativos.agenda_choque_previo IS
  'Choques que ya existían al instalar la agenda. Solo informa: nada se corrigió ni se borró.';

CREATE OR REPLACE FUNCTION servicios_educativos.fn_proteger_ocupacion()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  -- Dentro de otro trigger la profundidad es 2 o más.
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_agenda_ocupacion_derivada',
      MESSAGE = 'La ocupación se deriva de las citas y las clases de curso: no se escribe a mano.';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $fn$;

-- Lo que también ocupa y no está en `agenda_ocupacion`: clases por hora sin cita, y las clases de
-- curso para sus alumnos inscritos. Una clase sin cerrar cuenta un minuto: no se sabe cuándo termina.
-- Se mira desde el día anterior porque una clase puede pasar la medianoche.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_ocupacion_externa(p_desde timestamp, p_hasta timestamp)
RETURNS TABLE (tipo text, id_recurso bigint, periodo tsrange) LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT r.tipo, r.id_recurso, x.periodo
    FROM servicios_educativos.clase_por_hora c
   CROSS JOIN LATERAL (SELECT tsrange(c.hora_llegada, GREATEST(c.hora_salida, c.hora_llegada + interval '1 minute')) AS periodo) x
   CROSS JOIN LATERAL (VALUES ('TUTOR', c.id_tutor), ('ALUMNO', c.id_estudiante),
     ('AULA', CASE WHEN c.modalidad IS DISTINCT FROM 'VIRTUAL' THEN c.id_aula END)) AS r(tipo, id_recurso)
   WHERE c.hora_llegada >= p_desde::date - 1 AND c.hora_llegada < p_hasta AND x.periodo && tsrange(p_desde, p_hasta)
     AND r.id_recurso IS NOT NULL
     AND c.estado_operativo <> 'ANULADA' AND LOWER(COALESCE(c.estado_registro, 'activo')) = 'activo'
     AND NOT EXISTS (SELECT 1 FROM servicios_educativos.cita ci WHERE ci.id_clase = c.id_clase)
  UNION ALL
  SELECT 'ALUMNO', i.id_estudiante, tsrange(cc.fecha + cc.hora_inicio_real, cc.fecha + cc.hora_fin_real)
    FROM servicios_educativos.clase_curso cc
    JOIN servicios_educativos.inscripcion_curso i ON i.id_curso_version = cc.id_curso_version
     AND i.estado = 'ACTIVA' AND LOWER(COALESCE(i.estado_registro, 'activo')) = 'activo'
   WHERE cc.fecha BETWEEN p_desde::date AND p_hasta::date AND cc.estado_registro IS NOT FALSE
     AND cc.estado NOT IN ('Cancelada', 'Reprogramada')
     AND tsrange(cc.fecha + cc.hora_inicio_real, cc.fecha + cc.hora_fin_real) && tsrange(p_desde, p_hasta)
$fn$;

-- Lanza el mismo error que un choque si el recurso está en una de esas clases o bloqueado.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_exigir_recurso_libre(p_tipo text, p_id bigint, p_periodo tsrange)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM servicios_educativos.bloqueo_agenda b
              WHERE LOWER(b.estado_registro) = 'activo' AND tsrange(b.inicio, b.fin) && p_periodo
                AND CASE p_tipo WHEN 'TUTOR' THEN b.id_tutor WHEN 'AULA' THEN b.id_aula END = p_id) THEN
    RAISE EXCEPTION USING ERRCODE = '23P01', CONSTRAINT = 'ck_agenda_bloqueo',
      MESSAGE = 'El tutor o el aula tienen ese horario bloqueado.';
  END IF;
  IF EXISTS (SELECT 1 FROM servicios_educativos.fn_ocupacion_externa(lower(p_periodo), upper(p_periodo)) o
              WHERE o.tipo = p_tipo AND o.id_recurso = p_id) THEN
    RAISE EXCEPTION USING ERRCODE = '23P01', CONSTRAINT = 'ck_agenda_externa',
      MESSAGE = CASE p_tipo WHEN 'TUTOR' THEN 'El tutor ya tiene otra clase en ese horario.'
                            WHEN 'AULA' THEN 'El aula ya está ocupada en ese horario.'
                            ELSE 'Un alumno ya tiene otra clase en ese horario.' END;
  END IF;
END $fn$;

-- ── Clases de curso ──────────────────────────────────────────────────────────────────────

-- Una clase en línea no usa el aula aunque la tenga anotada.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_recursos_de_curso(p servicios_educativos.clase_curso)
RETURNS TABLE (tipo text, id_recurso bigint, periodo tsrange) LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT r.tipo, r.id_recurso, tsrange(p.fecha + p.hora_inicio_real, p.fecha + p.hora_fin_real)
    FROM (VALUES ('TUTOR', p.id_tutor), ('AULA', CASE WHEN p.modalidad IS DISTINCT FROM 'Online' THEN p.id_aula END))
      AS r(tipo, id_recurso)
   WHERE r.id_recurso IS NOT NULL AND p.estado_registro IS NOT FALSE
     AND p.estado NOT IN ('Cancelada', 'Reprogramada')
$fn$;

CREATE OR REPLACE FUNCTION servicios_educativos.fn_ocupar_curso()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_antes jsonb;
  v_despues jsonb;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT jsonb_agg(to_jsonb(r) ORDER BY r.tipo) INTO v_antes FROM servicios_educativos.fn_recursos_de_curso(OLD) r;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    SELECT jsonb_agg(to_jsonb(r) ORDER BY r.tipo) INTO v_despues FROM servicios_educativos.fn_recursos_de_curso(NEW) r;
  END IF;
  -- Marcar dictada o anotar un tema no toca la ocupación: lo antiguo conserva su tolerancia.
  IF v_antes IS NOT DISTINCT FROM v_despues THEN RETURN NULL; END IF;

  PERFORM servicios_educativos.fn_agenda_turno();
  IF TG_OP <> 'INSERT' THEN
    DELETE FROM servicios_educativos.agenda_ocupacion WHERE origen = 'CURSO' AND id_origen = OLD.id_clase_curso;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    INSERT INTO servicios_educativos.agenda_ocupacion (tipo, id_recurso, periodo, origen, id_origen)
    SELECT r.tipo, r.id_recurso, r.periodo, 'CURSO', NEW.id_clase_curso
      FROM servicios_educativos.fn_recursos_de_curso(NEW) r;
    PERFORM servicios_educativos.fn_exigir_recurso_libre(r.tipo, r.id_recurso, r.periodo)
       FROM servicios_educativos.fn_recursos_de_curso(NEW) r;
  END IF;
  RETURN NULL;
END $fn$;

-- ── Lo que ya existía ────────────────────────────────────────────────────────────────────

DO $do$
DECLARE
  v_choques integer;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ex_agenda_ocupacion') THEN RETURN; END IF;

  INSERT INTO servicios_educativos.agenda_ocupacion (tipo, id_recurso, periodo, origen, id_origen)
  SELECT r.tipo, r.id_recurso, r.periodo, 'CURSO', cc.id_clase_curso
    FROM servicios_educativos.clase_curso cc CROSS JOIN LATERAL servicios_educativos.fn_recursos_de_curso(cc) r;

  UPDATE servicios_educativos.agenda_ocupacion a SET llave = 0
   WHERE EXISTS (SELECT 1 FROM servicios_educativos.agenda_ocupacion b
                  WHERE b.tipo = a.tipo AND b.id_recurso = a.id_recurso AND b.id_ocupacion <> a.id_ocupacion
                    AND lower(b.periodo)::date = lower(a.periodo)::date AND b.periodo && a.periodo);

  ALTER TABLE servicios_educativos.agenda_ocupacion ADD CONSTRAINT ex_agenda_ocupacion
    EXCLUDE USING gist (tipo WITH =, id_recurso WITH =, periodo WITH &&, llave WITH <>)
    DEFERRABLE INITIALLY IMMEDIATE;

  -- Una clase por hora sin cerrar cuenta un minuto: se sabe cuándo empezó, no cuándo terminó.
  WITH uso AS (
    SELECT o.tipo::text, o.id_recurso, o.origen::text, o.id_origen, o.periodo, NULL::bigint AS tutor, NULL::bigint AS aula
      FROM servicios_educativos.agenda_ocupacion o
    UNION ALL
    SELECT r.tipo, r.id_recurso, 'CLASE_POR_HORA', c.id_clase,
           tsrange(c.hora_llegada, GREATEST(c.hora_salida, c.hora_llegada + interval '1 minute')), c.id_tutor, c.id_aula
      FROM servicios_educativos.clase_por_hora c
     CROSS JOIN LATERAL (VALUES ('TUTOR', c.id_tutor), ('AULA', c.id_aula), ('ALUMNO', c.id_estudiante)) AS r(tipo, id_recurso)
     WHERE c.estado_operativo <> 'ANULADA' AND LOWER(COALESCE(c.estado_registro, 'activo')) = 'activo'
  )
  INSERT INTO servicios_educativos.agenda_choque_previo
    (tipo, id_recurso, origen_a, id_a, periodo_a, origen_b, id_b, periodo_b)
  SELECT a.tipo, a.id_recurso, a.origen, a.id_origen, a.periodo, b.origen, b.id_origen, b.periodo
    FROM uso a
    JOIN uso b ON b.tipo = a.tipo AND b.id_recurso = a.id_recurso
              AND lower(b.periodo)::date = lower(a.periodo)::date AND b.periodo && a.periodo
              AND (b.origen, b.id_origen) > (a.origen, a.id_origen)
   -- Mismo tutor en la misma aula a la vez: es una clase de grupo anotada por alumno.
   WHERE a.tipo = 'ALUMNO' OR (a.tutor, a.aula) IS DISTINCT FROM (b.tutor, b.aula) OR a.tutor IS NULL
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_choques = ROW_COUNT;
  IF v_choques > 0 THEN
    RAISE WARNING 'Había % choque(s) de horario anteriores a la agenda. No se modificó nada: revísalos en servicios_educativos.agenda_choque_previo.', v_choques;
  END IF;
END $do$;

CREATE OR REPLACE TRIGGER trg_proteger_ocupacion BEFORE INSERT OR UPDATE OR DELETE ON servicios_educativos.agenda_ocupacion
  FOR EACH ROW EXECUTE FUNCTION servicios_educativos.fn_proteger_ocupacion();
CREATE OR REPLACE TRIGGER trg_ocupar_agenda AFTER INSERT OR UPDATE OR DELETE ON servicios_educativos.clase_curso
  FOR EACH ROW EXECUTE FUNCTION servicios_educativos.fn_ocupar_curso();

-- ── Citas ────────────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION servicios_educativos.fn_ocupar_cita(p_id_cita bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  PERFORM servicios_educativos.fn_agenda_turno();
  DELETE FROM servicios_educativos.agenda_ocupacion WHERE origen = 'CITA' AND id_origen = p_id_cita;
  INSERT INTO servicios_educativos.agenda_ocupacion (tipo, id_recurso, periodo, origen, id_origen)
  SELECT r.tipo, r.id_recurso, tsrange(c.inicio, c.fin), 'CITA', c.id_cita
    FROM servicios_educativos.cita c
   CROSS JOIN LATERAL (
     SELECT 'TUTOR', c.id_tutor UNION ALL SELECT 'AULA', c.id_aula
     UNION ALL SELECT 'ALUMNO', e.id_estudiante FROM servicios_educativos.cita_estudiante e
                WHERE e.id_cita = c.id_cita AND e.estado <> 'RETIRADO') AS r(tipo, id_recurso)
   WHERE c.id_cita = p_id_cita AND c.estado_registro = 'Activo' AND c.estado NOT IN ('CANCELADA', 'REPROGRAMADA');
END $fn$;

CREATE OR REPLACE FUNCTION servicios_educativos.fn_cita_ocupa()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.inicio, NEW.fin, NEW.id_tutor, NEW.id_aula, NEW.estado_registro,
                           NEW.estado IN ('CANCELADA', 'REPROGRAMADA'))
     IS NOT DISTINCT FROM (OLD.inicio, OLD.fin, OLD.id_tutor, OLD.id_aula, OLD.estado_registro,
                           OLD.estado IN ('CANCELADA', 'REPROGRAMADA')) THEN
    RETURN NULL;
  END IF;
  PERFORM servicios_educativos.fn_ocupar_cita(NEW.id_cita);

  -- Un bloqueo puede ponerse sobre clases que ya estaban, pero nada se agenda encima de él.
  IF NEW.estado_registro = 'Activo' AND NEW.estado NOT IN ('CANCELADA', 'REPROGRAMADA') THEN
    PERFORM servicios_educativos.fn_exigir_recurso_libre('TUTOR', NEW.id_tutor, tsrange(NEW.inicio, NEW.fin));
    PERFORM servicios_educativos.fn_exigir_recurso_libre('AULA', NEW.id_aula, tsrange(NEW.inicio, NEW.fin));
    PERFORM servicios_educativos.fn_exigir_recurso_libre('ALUMNO', e.id_estudiante, tsrange(NEW.inicio, NEW.fin))
       FROM servicios_educativos.cita_estudiante e WHERE e.id_cita = NEW.id_cita AND e.estado <> 'RETIRADO';
  END IF;
  RETURN NULL;
END $fn$;

CREATE OR REPLACE FUNCTION servicios_educativos.fn_cita_estudiante_ocupa()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  -- Asistir o faltar no cambia quién está ocupado.
  IF TG_OP = 'UPDATE' AND NEW.id_estudiante = OLD.id_estudiante
     AND (NEW.estado = 'RETIRADO') = (OLD.estado = 'RETIRADO') THEN
    RETURN NULL;
  END IF;
  PERFORM servicios_educativos.fn_ocupar_cita(NEW.id_cita);
  IF NEW.estado <> 'RETIRADO' THEN
    PERFORM servicios_educativos.fn_exigir_recurso_libre('ALUMNO', NEW.id_estudiante, tsrange(c.inicio, c.fin))
       FROM servicios_educativos.cita c
      WHERE c.id_cita = NEW.id_cita AND c.estado_registro = 'Activo' AND c.estado NOT IN ('CANCELADA', 'REPROGRAMADA');
  END IF;
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_cita_ocupa AFTER INSERT OR UPDATE ON servicios_educativos.cita
  FOR EACH ROW EXECUTE FUNCTION servicios_educativos.fn_cita_ocupa();
CREATE OR REPLACE TRIGGER trg_cita_ocupa AFTER INSERT OR UPDATE OF estado, id_estudiante ON servicios_educativos.cita_estudiante
  FOR EACH ROW EXECUTE FUNCTION servicios_educativos.fn_cita_estudiante_ocupa();
