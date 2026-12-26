-- 101_pago_por_cursos.sql
-- Propósito:
--   Las horas de curso entran en el pago al tutor, igual que las clases por hora y con su misma tarifa
--   (`fn_pago_hora_tutor`: la general, o la propia del tutor si tiene).
--
--   * Una sesión de curso se paga si se dictó: coordinación la marcó «Dictada», o ya terminó y en su
--     asistencia hay al menos un presente. Si no vino nadie, no entra sola: coordinación la marca.
--   * Se paga una sola vez, por sus horas programadas. Mientras esté en una liquidación vigente no
--     cambian su tutor, su fecha, su horario ni su estado.
--   * Lo que ya se pagó con un ajuste a mano se anota aparte, y deja de estar por pagar.
--
-- Datos: no paga nada. Las sesiones anteriores ya dictadas aparecen como pendientes en su periodo.
-- Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.pago_tutor', 'contabilidad.pago_tutor_detalle',
  'contabilidad.v_pendientes_pago_tutor'], 'ACCESS EXCLUSIVE');

CREATE OR REPLACE VIEW servicios_educativos.v_sesion_curso AS
SELECT k.id_clase_curso, k.id_curso_version, k.id_tutor, k.id_aula, k.fecha + k.hora_inicio_real AS inicio, k.fecha + k.hora_fin_real AS fin,
       k.estado = 'Dictada' OR (x.abierta AND x.termino AND a.presentes > 0) AS dictada,
       x.abierta AND x.termino AND a.anotados = 0 AS sin_asistencia
  FROM servicios_educativos.clase_curso k
  CROSS JOIN LATERAL (SELECT k.estado IN ('Programada', 'En curso') AS abierta,
                             k.fecha + k.hora_fin_real <= servicios_educativos.fn_agenda_ahora() AS termino) x
  CROSS JOIN LATERAL (SELECT COUNT(*) AS anotados, COUNT(*) FILTER (WHERE s.estado_asistencia IN ('Asistió', 'Tardanza', 'En línea')) AS presentes
                        FROM servicios_educativos.asistencia_clase_curso s
                       WHERE s.id_clase_curso = k.id_clase_curso AND s.estado_registro IS NOT FALSE) a
 WHERE k.estado_registro IS NOT FALSE;
COMMENT ON VIEW servicios_educativos.v_sesion_curso IS
  'Sesiones de curso con lo que se deduce de su asistencia: si se dictó y si falta tomarla.';

ALTER TABLE contabilidad.pago_tutor_detalle
  ADD COLUMN IF NOT EXISTS id_clase_curso bigint REFERENCES servicios_educativos.clase_curso (id_clase_curso),
  DROP CONSTRAINT IF EXISTS ck_pago_tutor_detalle_concepto;
ALTER TABLE contabilidad.pago_tutor_detalle ADD CONSTRAINT ck_pago_tutor_detalle_concepto CHECK (
  concepto = ANY (ARRAY['CLASE', 'FALTA', 'CANCELACION_TARDIA', 'CURSO']::text[]) AND (importe IS NULL OR importe >= 0)
  AND CASE concepto
        WHEN 'CURSO' THEN id_clase_curso IS NOT NULL AND num_nonnulls(id_clase, id_cita) = 0 AND segundos > 0
        WHEN 'CLASE' THEN id_clase IS NOT NULL AND id_clase_curso IS NULL AND (horas_pasadas IS NOT NULL OR segundos > 0)
        ELSE id_clase IS NULL AND id_cita IS NOT NULL AND id_clase_curso IS NULL END);
CREATE UNIQUE INDEX IF NOT EXISTS ux_pago_tutor_detalle_curso ON contabilidad.pago_tutor_detalle (id_clase_curso) WHERE vigente;
COMMENT ON COLUMN contabilidad.pago_tutor_detalle.id_clase_curso IS 'La sesión de curso que se paga, en vez de una clase por hora.';

CREATE TABLE IF NOT EXISTS contabilidad.clase_curso_pagada_aparte (
  id_pagada_aparte bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_clase_curso bigint NOT NULL REFERENCES servicios_educativos.clase_curso (id_clase_curso),
  motivo varchar(200) NOT NULL CHECK (btrim(motivo) <> ''),
  id_usuario_creador bigint NOT NULL,
  fecha_registro timestamptz NOT NULL DEFAULT now(),
  quitada_por bigint,
  quitada_en timestamptz,
  CHECK (num_nonnulls(quitada_por, quitada_en) IN (0, 2))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_clase_curso_pagada_aparte
  ON contabilidad.clase_curso_pagada_aparte (id_clase_curso) WHERE quitada_en IS NULL;
COMMENT ON TABLE contabilidad.clase_curso_pagada_aparte IS
  'Sesiones de curso que ya se pagaron fuera de su renglón, por ejemplo con un ajuste a mano: no vuelven a estar por pagar.';
SELECT seguridad.fn_auditar_tabla('contabilidad.clase_curso_pagada_aparte');

-- La de la 073 más las sesiones de curso. `id_clase_curso` va al final para no mover las demás columnas.
CREATE OR REPLACE VIEW contabilidad.v_pendientes_pago_tutor AS
WITH pendiente AS (
  SELECT k.id_clase, k.id_tutor, k.hora_llegada, k.hora_salida, COALESCE(c.tarifa_tutor_hora, g.pago_hora)::numeric(12,2) AS tarifa,
         c.id_cita, 'CLASE' AS concepto, EXTRACT(EPOCH FROM k.hora_salida - k.hora_llegada) AS segundos, NULL::numeric AS cargo,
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
  SELECT NULL, s.id_tutor::int, s.inicio, s.fin, g.pago_hora::numeric(12,2), NULL, 'CURSO', EXTRACT(EPOCH FROM s.fin - s.inicio), NULL,
         s.id_clase_curso
    FROM servicios_educativos.v_sesion_curso s
    CROSS JOIN LATERAL servicios_educativos.fn_pago_hora_tutor(s.id_tutor::int, s.inicio::date) g
   WHERE s.dictada AND s.id_tutor IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM contabilidad.clase_curso_pagada_aparte x WHERE x.id_clase_curso = s.id_clase_curso AND x.quitada_en IS NULL)
)
SELECT p.id_clase, p.id_tutor, p.hora_llegada, p.hora_salida, p.segundos / 60.0 AS minutos_real, p.tarifa AS tarifa_hora_actual,
       p.id_cita, p.concepto, p.segundos::int AS segundos,
       COALESCE(p.cargo, round(p.tarifa * p.segundos / 3600, 2))::numeric(12,2) AS importe,
       CASE WHEN p.id_cita IS NOT NULL THEN EXISTS (SELECT 1 FROM contabilidad.declaracion_cobro d
                                                     WHERE d.id_cita = p.id_cita AND d.estado = 'CONFIRMADA')
            WHEN p.id_clase_curso IS NOT NULL THEN true END AS confirmada,
       p.id_clase_curso
  FROM pendiente p
 WHERE NOT EXISTS (SELECT 1 FROM contabilidad.pago_tutor_detalle d
                    WHERE d.vigente AND (d.id_clase = p.id_clase OR d.id_cita = p.id_cita OR d.id_clase_curso = p.id_clase_curso));

-- Lo que ya está en una liquidación no cambia por debajo de ella.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_proteger_sesion_liquidada()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_numero text;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.id_tutor, NEW.fecha, NEW.hora_inicio_real, NEW.hora_fin_real, NEW.estado_registro IS NOT FALSE, NEW.id_curso_version)
       IS NOT DISTINCT FROM (OLD.id_tutor, OLD.fecha, OLD.hora_inicio_real, OLD.hora_fin_real, OLD.estado_registro IS NOT FALSE, OLD.id_curso_version)
     AND NEW.estado NOT IN ('Cancelada', 'Reprogramada') THEN
    RETURN NEW;
  END IF;
  SELECT COALESCE(p.numero, 'N.º ' || p.id_pago_tutor) INTO v_numero FROM contabilidad.pago_tutor_detalle d
    JOIN contabilidad.pago_tutor p USING (id_pago_tutor) WHERE d.vigente AND d.id_clase_curso = OLD.id_clase_curso;
  IF v_numero IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_sesion_liquidada',
      MESSAGE = format('Esta clase del curso ya está en la liquidación %s: anúlala antes de cambiarla.', v_numero);
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $fn$;
CREATE OR REPLACE TRIGGER trg_proteger_sesion_liquidada BEFORE UPDATE OR DELETE ON servicios_educativos.clase_curso
  FOR EACH ROW EXECUTE FUNCTION servicios_educativos.fn_proteger_sesion_liquidada();
