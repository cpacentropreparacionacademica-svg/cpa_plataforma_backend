-- 117_clases_que_no_traban.sql
-- Propósito:
--   * Coordinación cambia o cancela una clase en curso aunque la iniciara una persona, no solo el reloj.
--     `cita.inicio_quitado` guarda desde cuándo se daba, para reanudarla sin mover los minutos del tutor.
--   * No se da de baja un curso con clases por dar: seguían ocupando al tutor y el aula, y no se podían
--     cancelar.
--   * Lo que vale la hora de una clase de curso queda fijo al anotar su asistencia o marcarla dictada.
--     Cambiar después el pago por hora del tutor no recalcula lo que ya dio.
--   * Una clase particular del calendario se paga al tutor por su tiempo programado, como las de curso, y no
--     por lo que pasó entre iniciarla y cerrarla.
--
-- Convive con la versión anterior de la API: todo lo nuevo lo llenan los disparadores.
-- Datos: las clases de curso ya dadas quedan con lo que se les pagó o, si nada, con el pago vigente al
-- migrar; los borradores de liquidación se recalculan, y lo aprobado o pagado no se mueve. Idempotente: al
-- repetirla no cambia nada.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.cita', 'servicios_educativos.curso_version',
  'servicios_educativos.clase_curso', 'servicios_educativos.asistencia_clase_curso', 'contabilidad.pago_tutor',
  'contabilidad.pago_tutor_detalle', 'contabilidad.v_pendientes_pago_tutor'],
  'ACCESS EXCLUSIVE');

-- Clases en curso --------------------------------------------------------------------------------
ALTER TABLE servicios_educativos.cita ADD COLUMN IF NOT EXISTS inicio_quitado jsonb;
COMMENT ON COLUMN servicios_educativos.cita.inicio_quitado IS
  'Coordinación la cambió ya empezada: por tutor, {inicio, llegada} de entonces. Vale si la retoma él a la misma hora programada.';

CREATE OR REPLACE FUNCTION servicios_educativos.fn_cita_antes()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  -- Coordinación quita el inicio, lo hiciera el reloj o una persona: vuelve a estar programada y suelta la clase, que se anula.
  v_sin_inicio boolean := TG_OP = 'UPDATE' AND OLD.estado = 'EN_CURSO' AND NEW.estado = 'PROGRAMADA'
    AND NOT NEW.iniciada_sola AND NEW.id_clase IS NULL;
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
     AND NOT v_sin_inicio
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
  IF v_sin_inicio THEN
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
         AND NOT v_sin_inicio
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

-- Cursos -----------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION servicios_educativos.fn_curso_sin_clases_por_dar()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_cuantas int;
  v_desde date;
BEGIN
  SELECT count(*), min(k.fecha) INTO v_cuantas, v_desde FROM servicios_educativos.clase_curso k
   WHERE k.id_curso_version = NEW.id_curso_version AND k.estado_registro IS NOT FALSE AND k.estado IN ('Programada', 'En curso')
     AND k.fecha + k.hora_fin_real > servicios_educativos.fn_agenda_ahora();
  IF v_cuantas > 0 THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_curso_con_clases',
      MESSAGE = format('Cancela primero sus clases: le %s por dar desde el %s.',
        CASE v_cuantas WHEN 1 THEN 'queda una' ELSE format('quedan %s', v_cuantas) END, to_char(v_desde, 'DD/MM/YYYY'));
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_curso_sin_clases_por_dar BEFORE UPDATE OF estado_registro ON servicios_educativos.curso_version
  FOR EACH ROW WHEN (OLD.estado_registro IS NOT FALSE AND NEW.estado_registro IS FALSE)
  EXECUTE FUNCTION servicios_educativos.fn_curso_sin_clases_por_dar();

-- Aparte de la clase: anotar la asistencia no cambia su versión ni toma el turno de la agenda.
CREATE TABLE IF NOT EXISTS servicios_educativos.clase_curso_pago (
  id_clase_curso bigint PRIMARY KEY REFERENCES servicios_educativos.clase_curso (id_clase_curso) ON DELETE CASCADE,
  id_tutor bigint NOT NULL,
  fecha date NOT NULL,
  pago_hora numeric(12,2) NOT NULL CHECK (pago_hora >= 0),
  fijado_en timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE servicios_educativos.clase_curso_pago IS
  'Lo que valía la hora del tutor al anotar la asistencia de una clase de curso. Vale mientras sigan su tutor y su fecha.';
SELECT seguridad.fn_auditar_tabla('servicios_educativos.clase_curso_pago');

CREATE OR REPLACE FUNCTION servicios_educativos.fn_fijar_pago_de_sesion()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  INSERT INTO servicios_educativos.clase_curso_pago AS f (id_clase_curso, id_tutor, fecha, pago_hora)
  SELECT k.id_clase_curso, k.id_tutor, k.fecha, g.pago_hora FROM servicios_educativos.clase_curso k
   CROSS JOIN LATERAL servicios_educativos.fn_pago_hora_tutor(k.id_tutor, k.fecha) g
   WHERE k.id_clase_curso = NEW.id_clase_curso AND g.pago_hora IS NOT NULL
     AND (k.estado = 'Dictada' OR EXISTS (SELECT 1 FROM servicios_educativos.asistencia_clase_curso a
                                           WHERE a.id_clase_curso = k.id_clase_curso AND a.estado_registro IS NOT FALSE))
  ON CONFLICT (id_clase_curso) DO UPDATE SET id_tutor = EXCLUDED.id_tutor, fecha = EXCLUDED.fecha, pago_hora = EXCLUDED.pago_hora, fijado_en = now()
   WHERE (f.id_tutor, f.fecha) IS DISTINCT FROM (EXCLUDED.id_tutor, EXCLUDED.fecha);
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_fijar_pago AFTER INSERT OR UPDATE ON servicios_educativos.asistencia_clase_curso
  FOR EACH ROW EXECUTE FUNCTION servicios_educativos.fn_fijar_pago_de_sesion();
CREATE OR REPLACE TRIGGER trg_fijar_pago AFTER INSERT OR UPDATE OF estado, id_tutor, fecha ON servicios_educativos.clase_curso
  FOR EACH ROW EXECUTE FUNCTION servicios_educativos.fn_fijar_pago_de_sesion();

INSERT INTO servicios_educativos.clase_curso_pago (id_clase_curso, id_tutor, fecha, pago_hora)
SELECT s.id_clase_curso, s.id_tutor, s.inicio::date, COALESCE(d.tarifa_hora_aplicada, g.pago_hora)
  FROM servicios_educativos.v_sesion_curso s
  LEFT JOIN contabilidad.pago_tutor_detalle d ON d.id_clase_curso = s.id_clase_curso AND d.vigente
 CROSS JOIN LATERAL servicios_educativos.fn_pago_hora_tutor(s.id_tutor, s.inicio::date) g
 WHERE s.dictada AND s.id_tutor IS NOT NULL AND COALESCE(d.tarifa_hora_aplicada, g.pago_hora) IS NOT NULL
ON CONFLICT (id_clase_curso) DO NOTHING;

-- La de la 101, con lo que quedó fijo. Una clase del calendario se paga por su tiempo programado, se inicie
-- o se cierre cuando se cierre; la que se anotó sin calendario no tiene otro que el real.
CREATE OR REPLACE VIEW contabilidad.v_pendientes_pago_tutor AS
WITH pendiente AS (
  SELECT k.id_clase, k.id_tutor, k.hora_llegada, k.hora_salida, COALESCE(c.tarifa_tutor_hora, g.pago_hora)::numeric(12,2) AS tarifa,
         c.id_cita, 'CLASE' AS concepto, EXTRACT(EPOCH FROM COALESCE(c.fin - c.inicio, k.hora_salida - k.hora_llegada)) AS segundos, NULL::numeric AS cargo,
         NULL::bigint AS id_clase_curso
    FROM servicios_educativos.clase_por_hora k
    CROSS JOIN LATERAL servicios_educativos.fn_pago_hora_tutor(k.id_tutor, k.hora_llegada::date) g
    LEFT JOIN servicios_educativos.cita c ON c.id_clase = k.id_clase
   WHERE k.estado_operativo = 'CERRADA'
  UNION ALL
  SELECT NULL, c.id_tutor::int, c.inicio, NULL, c.tarifa_tutor_hora::numeric(12,2), c.id_cita,
         CASE c.estado WHEN 'CANCELADA' THEN 'CANCELACION_TARDIA' ELSE 'FALTA' END, NULL, c.pago_tutor_cargo, NULL
    FROM servicios_educativos.cita c
   WHERE c.id_clase IS NULL AND c.pago_tutor_cargo > 0 AND c.estado_registro = 'Activo'
  UNION ALL
  SELECT NULL, s.id_tutor::int, s.inicio, s.fin, COALESCE(f.pago_hora, g.pago_hora)::numeric(12,2), NULL, 'CURSO', EXTRACT(EPOCH FROM s.fin - s.inicio), NULL,
         s.id_clase_curso
    FROM servicios_educativos.v_sesion_curso s
    CROSS JOIN LATERAL servicios_educativos.fn_pago_hora_tutor(s.id_tutor::int, s.inicio::date) g
    LEFT JOIN servicios_educativos.clase_curso_pago f ON f.id_clase_curso = s.id_clase_curso AND f.id_tutor = s.id_tutor AND f.fecha = s.inicio::date
   WHERE s.dictada AND s.id_tutor IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM contabilidad.clase_curso_pagada_aparte x WHERE x.id_clase_curso = s.id_clase_curso AND x.quitada_en IS NULL)
)
SELECT p.id_clase, p.id_tutor, p.hora_llegada, p.hora_salida, EXTRACT(EPOCH FROM p.hora_salida - p.hora_llegada) / 60.0 AS minutos_real, p.tarifa AS tarifa_hora_actual,
       p.id_cita, p.concepto, p.segundos::int AS segundos,
       COALESCE(p.cargo, round(p.tarifa * p.segundos / 3600, 2))::numeric(12,2) AS importe,
       CASE WHEN p.id_cita IS NOT NULL THEN EXISTS (SELECT 1 FROM contabilidad.declaracion_cobro d
                                                     WHERE d.id_cita = p.id_cita AND d.estado = 'CONFIRMADA')
            WHEN p.id_clase_curso IS NOT NULL THEN true END AS confirmada,
       p.id_clase_curso
  FROM pendiente p
 WHERE NOT EXISTS (SELECT 1 FROM contabilidad.pago_tutor_detalle d
                    WHERE d.vigente AND (d.id_clase = p.id_clase OR d.id_cita = p.id_cita OR d.id_clase_curso = p.id_clase_curso));

COMMENT ON COLUMN contabilidad.pago_tutor_detalle.segundos IS
  'Lo que se paga: el tiempo programado de la clase, o el real si no estaba en el calendario. No se redondea: solo el importe, al centavo.';

-- Borradores ya preparados con el tiempo real: pasan al programado. Los aprobados y pagados no se tocan. Al
-- final: sus comprobaciones quedan para el cierre de la transacción.
WITH nuevo AS (
  SELECT d.id_pago_tutor_detalle AS id, EXTRACT(EPOCH FROM c.fin - c.inicio)::int AS segundos
    FROM contabilidad.pago_tutor_detalle d JOIN contabilidad.pago_tutor p USING (id_pago_tutor)
    JOIN servicios_educativos.cita c ON c.id_cita = d.id_cita
   WHERE p.estado_pago = 'BORRADOR' AND p.numero IS NOT NULL AND d.vigente AND d.concepto = 'CLASE'
)
UPDATE contabilidad.pago_tutor_detalle d
   SET segundos = n.segundos, horas_pasadas = NULLIF(round(n.segundos / 3600.0), 0), importe = round(d.tarifa_hora_aplicada * n.segundos / 3600, 2)
  FROM nuevo n WHERE n.id = d.id_pago_tutor_detalle AND d.segundos IS DISTINCT FROM n.segundos;

-- Si con un descuento a mano ya no quedara nada por pagar, se descarta: sus clases vuelven a estar pendientes.
UPDATE contabilidad.pago_tutor_detalle d SET vigente = false
  FROM contabilidad.pago_tutor p
 WHERE p.id_pago_tutor = d.id_pago_tutor AND p.estado_pago = 'BORRADOR' AND p.numero IS NOT NULL AND d.vigente
   AND p.ajustes + (SELECT sum(x.importe) FROM contabilidad.pago_tutor_detalle x WHERE x.id_pago_tutor = p.id_pago_tutor AND x.vigente) <= 0;
-- Nadie la anuló a mano: el porqué queda escrito en ella y en la auditoría.
WITH anulada AS (
  UPDATE contabilidad.pago_tutor p
     SET estado_pago = 'ANULADO', id_usuario_modificacion = NULL, fecha_modificacion = servicios_educativos.fn_agenda_ahora(),
         observacion = format('Se anuló al actualizar el sistema: con el pago por tiempo programado sus clases suman Bs %s y, con el ajuste de Bs %s, '
           || 'no quedaba nada por pagar. Sus clases volvieron a quedar pendientes: prepárala otra vez.', s.suma::numeric(12,2), p.ajustes::numeric(12,2))
    FROM (SELECT d.id_pago_tutor, sum(d.importe) AS suma, bool_or(d.vigente) AS vigente FROM contabilidad.pago_tutor_detalle d GROUP BY 1) s
   WHERE s.id_pago_tutor = p.id_pago_tutor AND NOT s.vigente AND p.estado_pago = 'BORRADOR' AND p.numero IS NOT NULL
  RETURNING p.id_pago_tutor, p.observacion
)
SELECT seguridad.fn_auditoria_agregar('MODIFICAR', 'contabilidad.pago_tutor', id_pago_tutor::text, NULL, NULL, jsonb_build_object('motivo', observacion))
  FROM anulada;
UPDATE contabilidad.pago_tutor p SET subtotal = s.subtotal, total = s.subtotal + p.ajustes
  FROM (SELECT d.id_pago_tutor, sum(d.importe) AS subtotal FROM contabilidad.pago_tutor_detalle d WHERE d.vigente GROUP BY 1) s
 WHERE s.id_pago_tutor = p.id_pago_tutor AND p.estado_pago = 'BORRADOR' AND p.numero IS NOT NULL AND s.subtotal <> p.subtotal;
