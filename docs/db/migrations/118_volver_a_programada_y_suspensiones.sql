-- 118_volver_a_programada_y_suspensiones.sql
-- Propósito:
--   * Coordinación vuelve a programar una clase cerrada por error, si contabilidad no la confirmó ni está
--     liquidada: queda como si no se hubiera cerrado. `cita.reabierta_*` dice quién, cuándo y por qué, y
--     `cita_estudiante.rebaja_previa` guarda la rebaja que tenía cada alumno antes de cerrarla.
--   * Paro o feriado: motivo de cancelación SUSPENSION, sin cargo.
--   * Aviso a coordinación cuando se da de baja a un tutor o un alumno con clases por dar.
--
-- Convive con la versión anterior de la API: la rebaja previa la guarda el disparador. De una clase cerrada
-- antes de migrar no se sabe: al volver a programarla conserva la que tiene.
-- Datos: solo agrega el motivo. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.cita', 'servicios_educativos.cita_estudiante',
  'servicios_educativos.motivo_cancelacion', 'servicios_educativos.aviso'], 'ACCESS EXCLUSIVE');

ALTER TABLE servicios_educativos.cita
  ADD COLUMN IF NOT EXISTS reabierta_motivo varchar(200),
  ADD COLUMN IF NOT EXISTS reabierta_por bigint,
  ADD COLUMN IF NOT EXISTS reabierta_en timestamptz;
COMMENT ON COLUMN servicios_educativos.cita.reabierta_motivo IS
  'Se había cerrado por error y coordinación la volvió a programar: por qué, la última vez. Todas quedan en cita_evento.';
ALTER TABLE servicios_educativos.cita_estudiante ADD COLUMN IF NOT EXISTS rebaja_previa jsonb;
COMMENT ON COLUMN servicios_educativos.cita_estudiante.rebaja_previa IS
  'Su rebaja justo antes de cerrar la clase, para volver a ella si se cerró por error.';

CREATE OR REPLACE FUNCTION servicios_educativos.fn_cita_antes()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  -- Coordinación quita el inicio, lo hiciera el reloj o una persona: vuelve a estar programada y suelta la clase, que se anula.
  v_sin_inicio boolean := TG_OP = 'UPDATE' AND OLD.estado = 'EN_CURSO' AND NEW.estado = 'PROGRAMADA'
    AND NOT NEW.iniciada_sola AND NEW.id_clase IS NULL;
  -- Coordinación la vuelve a programar: se cerró por error. Suelta la clase, que se anula, y conserva número y atraso.
  v_reabierta boolean := TG_OP = 'UPDATE' AND OLD.estado IN ('POR_CONFIRMAR', 'OBSERVADA', 'NO_ASISTIO') AND NEW.estado = 'PROGRAMADA'
    AND NEW.id_clase IS NULL AND NEW.reabierta_motivo IS NOT NULL AND current_setting('cpa.agenda_reabrir', true) = 'si';
  c_plan constant text[] := ARRAY['inicio', 'fin', 'id_tutor', 'id_aula', 'id_materia_tree', 'tarifa_tutor_hora', 'id_serie'];
BEGIN
  PERFORM servicios_educativos.fn_agenda_turno();
  NEW.cambio := nextval('servicios_educativos.agenda_cambio_seq');

  IF TG_OP = 'INSERT' THEN
    IF NEW.estado <> 'PROGRAMADA' OR NEW.numero IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cita_transicion',
        MESSAGE = 'Una clase nace programada y sin número.';
    END IF;
    RETURN NEW;
  END IF;

  NEW.version_registro := OLD.version_registro + 1;
  NEW.fecha_modificacion := now();

  IF NEW.estado <> OLD.estado
     AND NOT servicios_educativos.fn_cita_transicion_valida(OLD.estado, NEW.estado)
     AND NOT v_sin_inicio AND NOT v_reabierta
     AND NOT (OLD.estado IN ('CANCELADA', 'REPROGRAMADA') AND NEW.estado = 'PROGRAMADA'
              AND current_setting('cpa.agenda_deshacer', true) = 'si') THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cita_transicion',
      MESSAGE = format('Una clase en estado %s no puede pasar a %s.', lower(replace(OLD.estado, '_', ' ')),
                       lower(replace(NEW.estado, '_', ' ')));
  END IF;

  IF OLD.estado_registro = 'Inactivo' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cita_transicion',
      MESSAGE = 'Esta clase se deshizo y ya no se modifica.';
  END IF;

  IF NOT (OLD.estado = 'PROGRAMADA' OR NEW.estado = 'PROGRAMADA') AND EXISTS (
       SELECT 1 FROM unnest(c_plan) c WHERE to_jsonb(NEW) -> c IS DISTINCT FROM to_jsonb(OLD) -> c) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cita_transicion',
      MESSAGE = 'Solo se cambia el horario, el tutor o el aula de una clase programada.';
  END IF;

  -- Si sigue con su tutor y a su hora, al reanudarla no cambia desde cuándo se le paga.
  IF (v_sin_inicio OR v_reabierta) AND OLD.id_clase IS NOT NULL THEN
    SELECT COALESCE(OLD.inicio_quitado, '{}') || jsonb_build_object(k.id_tutor, jsonb_build_object(
             'inicio', to_char(OLD.inicio, 'YYYY-MM-DD"T"HH24:MI:SS'), 'llegada', to_char(k.hora_llegada, 'YYYY-MM-DD"T"HH24:MI:SS')))
      INTO NEW.inicio_quitado
      FROM servicios_educativos.clase_por_hora k WHERE k.id_clase = OLD.id_clase;
  END IF;

  -- La que perdió su inicio conserva su número: la numeración no se salta ni se repite.
  IF OLD.estado = 'PROGRAMADA' AND OLD.numero IS NOT NULL THEN
    NEW.numero := OLD.numero;
  END IF;
  IF (OLD.numero IS NOT NULL AND NEW.numero IS DISTINCT FROM OLD.numero)
     -- Si al final no vino nadie, no hubo clase: se suelta (y queda anulada).
     OR (OLD.id_clase IS NOT NULL AND NEW.id_clase IS DISTINCT FROM OLD.id_clase
         AND NOT v_sin_inicio AND NOT v_reabierta
         AND NOT (NEW.id_clase IS NULL AND NEW.estado = 'NO_ASISTIO' AND OLD.estado IN ('EN_CURSO', 'OBSERVADA')))
     OR (OLD.atraso_registrado IS NOT NULL
         AND (NEW.atraso_motivo, NEW.atraso_por, NEW.atraso_registrado)
             IS DISTINCT FROM (OLD.atraso_motivo, OLD.atraso_por, OLD.atraso_registrado)
         AND COALESCE(current_setting('cpa.agenda_deshacer', true), '') <> 'si') THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cita_transicion',
      MESSAGE = 'El número, la clase dictada y la marca de atraso no se quitan ni se cambian.';
  END IF;
  RETURN NEW;
END $fn$;

CREATE OR REPLACE FUNCTION servicios_educativos.fn_cita_estudiante_antes()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_estado text;
BEGIN
  SELECT estado INTO v_estado FROM servicios_educativos.cita WHERE id_cita = COALESCE(NEW.id_cita, OLD.id_cita);
  IF TG_OP = 'DELETE' OR v_estado = 'CONFIRMADA'
     OR (TG_OP = 'INSERT' AND v_estado <> 'PROGRAMADA')
     OR (TG_OP = 'UPDATE' AND NEW.id_cita <> OLD.id_cita)
     OR (TG_OP = 'UPDATE' AND v_estado <> 'PROGRAMADA'
         AND (NEW.id_estudiante, NEW.precio, NEW.precio_hora, NEW.precio_si_falta, NEW.estado = 'RETIRADO')
             IS DISTINCT FROM (OLD.id_estudiante, OLD.precio, OLD.precio_hora, OLD.precio_si_falta, OLD.estado = 'RETIRADO')) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cita_transicion',
      MESSAGE = 'Los alumnos y sus precios solo cambian mientras la clase está programada.';
  END IF;
  -- La asistencia se anota antes que lo acordado al cerrar.
  IF TG_OP = 'UPDATE' AND OLD.estado = 'PROGRAMADO' AND NEW.estado IN ('ASISTIO', 'FALTO') THEN
    NEW.rebaja_previa := jsonb_build_object(
      'descuento_monto', OLD.descuento_monto::text, 'descuento_motivo', OLD.descuento_motivo, 'descuento_por', OLD.descuento_por::text,
      'descuento_motivo_codigo', OLD.descuento_motivo_codigo, 'descuento_autorizado', OLD.descuento_autorizado::text,
      'descuento_rechazado', OLD.descuento_rechazado::text, 'descuento_resuelto_por', OLD.descuento_resuelto_por::text,
      'descuento_resuelto_motivo', OLD.descuento_resuelto_motivo);
  END IF;
  RETURN NEW;
END $fn$;

CREATE OR REPLACE FUNCTION servicios_educativos.fn_cita_evento()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_anterior text := CASE WHEN TG_OP = 'UPDATE' THEN OLD.estado END;
  -- Se había cerrado por error.
  v_reabierta boolean := COALESCE(v_anterior IN ('POR_CONFIRMAR', 'OBSERVADA', 'NO_ASISTIO') AND NEW.estado = 'PROGRAMADA', false);
  v_tipo text := CASE
    WHEN TG_OP = 'INSERT' THEN 'CREADA'
    WHEN v_reabierta OR NEW.estado_registro = 'Inactivo' OR (OLD.estado IN ('CANCELADA', 'REPROGRAMADA') AND NEW.estado = 'PROGRAMADA') THEN 'DESHECHA'
    WHEN OLD.estado = 'EN_CURSO' AND NEW.estado = 'PROGRAMADA' THEN 'EDITADA'
    WHEN NEW.estado <> OLD.estado THEN NEW.estado
    ELSE 'EDITADA' END;
  v_en_lugar text := CASE NEW.estado WHEN 'EN_CURSO' THEN NEW.iniciada_motivo
                                     WHEN 'POR_CONFIRMAR' THEN NEW.cerrada_motivo
                                     WHEN 'NO_ASISTIO' THEN NEW.cerrada_motivo END;
  v_sola boolean := v_tipo = 'EN_CURSO' AND NEW.iniciada_sola;
BEGIN
  INSERT INTO servicios_educativos.cita_evento
    (id_cita, tipo, estado_anterior, estado, id_tutor_anterior, version, id_usuario, motivo, en_lugar_del_tutor, datos)
  SELECT NEW.id_cita, v_tipo, v_anterior, NEW.estado,
         CASE WHEN TG_OP = 'UPDATE' AND OLD.id_tutor <> NEW.id_tutor THEN OLD.id_tutor END,
         NEW.version_registro,
         CASE WHEN NOT v_sola THEN COALESCE(NEW.id_usuario_modificacion, NEW.id_usuario_creador) END,
         CASE v_tipo WHEN 'CREADA' THEN COALESCE(NEW.atraso_motivo, NEW.reprogramacion_motivo)
                     WHEN 'CANCELADA' THEN concat_ws(': ', NEW.cancelacion_motivo, NEW.cancelacion_detalle)
                     WHEN 'REPROGRAMADA' THEN NEW.reprogramacion_motivo
                     WHEN 'OBSERVADA' THEN NEW.observacion
                     WHEN 'EDITADA' THEN CASE WHEN NEW.atraso_registrado IS DISTINCT FROM OLD.atraso_registrado THEN NEW.atraso_motivo END
                     WHEN 'DESHECHA' THEN CASE WHEN v_reabierta THEN NEW.reabierta_motivo END
                     ELSE v_en_lugar END,
         v_tipo IN ('EN_CURSO', 'POR_CONFIRMAR', 'NO_ASISTIO') AND v_en_lugar IS NOT NULL,
         jsonb_build_object('inicio', to_char(NEW.inicio, 'YYYY-MM-DD"T"HH24:MI:SS'),
                            'fin', to_char(NEW.fin, 'YYYY-MM-DD"T"HH24:MI:SS'),
                            'id_tutor', NEW.id_tutor::text, 'id_aula', NEW.id_aula::text,
                            'id_materia', NEW.id_materia_tree::text, 'motivo', NEW.motivo,
                            'alumnos', (SELECT COALESCE(jsonb_agg(e.id_estudiante::text ORDER BY e.id_estudiante), '[]')
                                          FROM servicios_educativos.cita_estudiante e
                                         WHERE e.id_cita = NEW.id_cita AND e.estado <> 'RETIRADO'))
         || CASE WHEN v_tipo = 'POR_CONFIRMAR' AND NEW.fin_anotado IS NOT NULL THEN jsonb_build_object('correccion_fin',
              jsonb_build_object('hora_anotada', to_char(NEW.fin_anotado, 'YYYY-MM-DD"T"HH24:MI:SS'),
                                 'motivo', NEW.fin_correccion_motivo)) ELSE '{}' END
         || CASE WHEN v_sola THEN '{"iniciada_sola": true}'::jsonb ELSE '{}' END
         || CASE WHEN v_anterior = 'EN_CURSO' AND NEW.estado = 'PROGRAMADA' THEN '{"inicio_anulado": true}'::jsonb ELSE '{}' END
         || CASE WHEN v_reabierta THEN '{"reabierta": true}'::jsonb ELSE '{}' END;
  RETURN NULL;
END $fn$;

INSERT INTO servicios_educativos.motivo_cancelacion (codigo, etiqueta, aplica_cargo, orden)
VALUES ('SUSPENSION', 'Paro, feriado o suspensión', false, 5) ON CONFLICT (codigo) DO NOTHING;

ALTER TABLE servicios_educativos.aviso DROP CONSTRAINT IF EXISTS aviso_tipo_check;
ALTER TABLE servicios_educativos.aviso ADD CONSTRAINT aviso_tipo_check CHECK (tipo = ANY (ARRAY['CLASE_PRONTO',
  'CLASE_EMPIEZA', 'CLASE_NO_INICIO', 'FALTA_ASISTENCIA', 'FALTA_CERRAR', 'CURSO_TERMINA', 'CLASE_ASIGNADA',
  'CLASE_QUITADA', 'BAJA_CON_CLASES', 'PROMESA_VENCE', 'PRUEBA']::text[]));
