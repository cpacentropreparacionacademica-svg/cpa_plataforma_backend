-- 103_cursos_que_se_repiten.sql
-- Propósito:
--   Un curso guarda cómo se repite, igual que un evento de calendario: qué días (también domingo), cada
--   cuántas semanas y hasta cuándo —una fecha o un número de clases—. Con eso se puede cambiar una clase,
--   las siguientes o todas, alargar o acortar el curso, y proponer el grupo siguiente cuando termina.
--
--   * `termina_tras` nulo: termina en `fecha_fin`. Con valor: tras esas clases, y `fecha_fin` es la última.
--   * `rige_desde`: desde cuándo vale esta repetición. Al cambiar «esta y las siguientes» empieza una nueva, y
--     las de antes quedan como estaban. «Cada 2 semanas» se cuenta desde su semana. Nula: `fecha_inicio`.
--   * `clase_curso.fecha_regla`: el día que le tocaba a una clase que se movió sola.
--
-- Datos: los cursos que ya existen quedan «cada semana, hasta su fecha de fin», que es lo que eran.
-- La versión anterior de la API sigue funcionando: todo lo nuevo tiene valor por defecto o admite vacío.
--
-- Además, la asistencia de una clase que ya está en un pago no puede pasar de «con presentes» a «sin presentes» ni al
-- revés: de eso depende que se pague. Se compara al terminar, porque la lista se guarda alumno por alumno.
-- Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.curso_version', 'servicios_educativos.horarios',
  'servicios_educativos.clase_curso', 'servicios_educativos.asistencia_clase_curso'], 'ACCESS EXCLUSIVE');

ALTER TABLE servicios_educativos.horarios
  ADD COLUMN IF NOT EXISTS hora_inicio_domingo time,
  ADD COLUMN IF NOT EXISTS hora_fin_domingo time;

ALTER TABLE servicios_educativos.curso_version
  ADD COLUMN IF NOT EXISTS cada_semanas smallint NOT NULL DEFAULT 1
    CONSTRAINT ck_curso_cada_semanas CHECK (cada_semanas BETWEEN 1 AND 8),
  ADD COLUMN IF NOT EXISTS termina_tras smallint
    CONSTRAINT ck_curso_termina_tras CHECK (termina_tras BETWEEN 1 AND 300),
  ADD COLUMN IF NOT EXISTS rige_desde date,
  ADD COLUMN IF NOT EXISTS sin_clases date[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS repite_a bigint
    CONSTRAINT fk_curso_repite_a REFERENCES servicios_educativos.curso_version (id_curso_version) ON DELETE SET NULL
    CONSTRAINT ck_curso_repite_a_otro CHECK (repite_a <> id_curso_version),
  ADD COLUMN IF NOT EXISTS no_repetir_en timestamptz,
  ADD COLUMN IF NOT EXISTS no_repetir_por bigint;
COMMENT ON COLUMN servicios_educativos.curso_version.cada_semanas IS 'Cada cuántas semanas se repite; la semana empieza en lunes.';
COMMENT ON COLUMN servicios_educativos.curso_version.termina_tras IS 'Termina tras este número de clases. Nulo: termina en fecha_fin.';
COMMENT ON COLUMN servicios_educativos.curso_version.rige_desde IS 'Desde cuándo vale esta repetición; cada_semanas se cuenta desde su semana. Nula: fecha_inicio.';
COMMENT ON COLUMN servicios_educativos.curso_version.sin_clases IS 'Días que le tocaban y no tienen clase: feriados que se saltaron y clases canceladas una por una.';
COMMENT ON COLUMN servicios_educativos.curso_version.repite_a IS 'El grupo anterior, del que este es la continuación.';
COMMENT ON COLUMN servicios_educativos.curso_version.no_repetir_en IS 'Cuándo se descartó abrir el grupo siguiente.';

ALTER TABLE servicios_educativos.clase_curso ADD COLUMN IF NOT EXISTS fecha_regla date;
COMMENT ON COLUMN servicios_educativos.clase_curso.fecha_regla IS
  'El día que le tocaba según la repetición, si la clase se movió sola. Nula: sigue la repetición.';

-- Un grupo tiene un solo siguiente, aunque dos personas lo confirmen a la vez.
CREATE UNIQUE INDEX IF NOT EXISTS ux_curso_version_siguiente ON servicios_educativos.curso_version (repite_a)
  WHERE repite_a IS NOT NULL AND estado_registro IS NOT FALSE;
CREATE INDEX IF NOT EXISTS ix_clase_curso_version_fecha ON servicios_educativos.clase_curso (id_curso_version, fecha);
CREATE INDEX IF NOT EXISTS ix_clase_curso_fecha ON servicios_educativos.clase_curso (fecha);

-- La versión del curso sube con cada cambio, también con los de la pantalla de registros.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_version_de_curso()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  NEW.version_registro := COALESCE(OLD.version_registro, 1) + 1;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_version_de_curso BEFORE UPDATE ON servicios_educativos.curso_version
  FOR EACH ROW EXECUTE FUNCTION servicios_educativos.fn_version_de_curso();

-- Quién vino se ve en el calendario: al anotarlo, las pantallas abiertas vuelven a pedirlo.
CREATE OR REPLACE TRIGGER trg_agenda_fondo AFTER INSERT OR UPDATE OR DELETE ON servicios_educativos.asistencia_clase_curso
  FOR EACH STATEMENT EXECUTE FUNCTION servicios_educativos.fn_agenda_marcar_fondo();

CREATE OR REPLACE FUNCTION servicios_educativos.fn_clase_con_presentes(p_clase bigint)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  SELECT EXISTS (SELECT 1 FROM servicios_educativos.asistencia_clase_curso s
                  WHERE s.id_clase_curso = p_clase AND s.estado_registro IS NOT FALSE
                    AND s.estado_asistencia IN ('Asistió', 'Tardanza', 'En línea'))
$fn$;

CREATE OR REPLACE FUNCTION servicios_educativos.fn_recordar_presentes()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_clase bigint;
BEGIN
  FOR v_clase IN SELECT DISTINCT x FROM unnest(ARRAY[CASE WHEN TG_OP <> 'INSERT' THEN OLD.id_clase_curso END,
                                                     CASE WHEN TG_OP <> 'DELETE' THEN NEW.id_clase_curso END]) x
                  WHERE x IS NOT NULL ORDER BY x LOOP
    -- Un pago que se está guardando ahora mismo termina antes, y entonces ya se ve.
    PERFORM 1 FROM servicios_educativos.clase_curso k WHERE k.id_clase_curso = v_clase FOR NO KEY UPDATE;
    IF COALESCE(current_setting('cpa.presentes_' || v_clase, true), '') = ''
       AND (EXISTS (SELECT 1 FROM contabilidad.pago_tutor_detalle d WHERE d.vigente AND d.id_clase_curso = v_clase)
         OR EXISTS (SELECT 1 FROM contabilidad.clase_curso_pagada_aparte a WHERE a.id_clase_curso = v_clase AND a.quitada_en IS NULL)) THEN
      PERFORM set_config('cpa.presentes_' || v_clase, servicios_educativos.fn_clase_con_presentes(v_clase)::text, true);
    END IF;
  END LOOP;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $fn$;
CREATE OR REPLACE TRIGGER trg_recordar_presentes BEFORE INSERT OR UPDATE OR DELETE ON servicios_educativos.asistencia_clase_curso
  FOR EACH ROW EXECUTE FUNCTION servicios_educativos.fn_recordar_presentes();

CREATE OR REPLACE FUNCTION servicios_educativos.fn_exigir_mismos_presentes()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_clase bigint;
  v_antes text;
BEGIN
  FOR v_clase IN SELECT DISTINCT x FROM unnest(ARRAY[CASE WHEN TG_OP <> 'INSERT' THEN OLD.id_clase_curso END,
                                                     CASE WHEN TG_OP <> 'DELETE' THEN NEW.id_clase_curso END]) x
                  WHERE x IS NOT NULL LOOP
    v_antes := COALESCE(current_setting('cpa.presentes_' || v_clase, true), '');
    IF v_antes <> '' AND v_antes::boolean <> servicios_educativos.fn_clase_con_presentes(v_clase) THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_asistencia_pagada',
        MESSAGE = 'Esta clase ya está en un pago. Anula primero la liquidación.';
    END IF;
  END LOOP;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_exigir_mismos_presentes ON servicios_educativos.asistencia_clase_curso;
CREATE CONSTRAINT TRIGGER trg_exigir_mismos_presentes AFTER INSERT OR UPDATE OR DELETE ON servicios_educativos.asistencia_clase_curso
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION servicios_educativos.fn_exigir_mismos_presentes();

CREATE OR REPLACE VIEW servicios_educativos.v_curso_por_terminar AS
SELECT cv.id_curso_version, u.termina,
       (SELECT COUNT(*)::int FROM servicios_educativos.inscripcion_curso i
         WHERE i.id_curso_version = cv.id_curso_version AND i.estado = 'ACTIVA'
           AND LOWER(COALESCE(i.estado_registro, 'activo')) = 'activo') AS inscritos
  FROM servicios_educativos.curso_version cv
  CROSS JOIN LATERAL (SELECT MAX(k.fecha) AS termina FROM servicios_educativos.clase_curso k
                       WHERE k.id_curso_version = cv.id_curso_version AND k.estado_registro IS NOT FALSE
                         AND k.estado NOT IN ('Cancelada', 'Reprogramada')) u
  CROSS JOIN LATERAL (SELECT servicios_educativos.fn_agenda_ahora()::date AS hoy) h
 WHERE cv.estado_registro IS NOT FALSE AND cv.id_horario IS NOT NULL AND cv.no_repetir_en IS NULL
   AND u.termina BETWEEN h.hoy - 14 AND h.hoy + 7
   AND NOT EXISTS (SELECT 1 FROM servicios_educativos.curso_version s
                    WHERE s.repite_a = cv.id_curso_version AND s.estado_registro IS NOT FALSE);
COMMENT ON VIEW servicios_educativos.v_curso_por_terminar IS
  'Cursos cuya última clase es en los próximos 7 días o fue en los últimos 14, sin grupo siguiente ni descartado.';
