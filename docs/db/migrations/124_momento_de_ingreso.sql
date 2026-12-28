-- 124_momento_de_ingreso.sql
-- Propósito: lo que le corresponde a quien entró a un curso empezado sale siempre del mismo momento, con su hora, y
-- lo que se le propuso al matricular no cambia solo si después se mueven las clases o cambia el precio del curso.
--
-- Una matrícula sin fila aquí, o cuya fecha se corrigió a mano, cuenta desde el inicio del día de su inscripción.
-- Datos: las que ya existen toman la hora en que se registraron, si fue ese mismo día. No cambia ningún importe.
-- Idempotente.

CREATE TABLE IF NOT EXISTS servicios_educativos.inscripcion_ingreso (
  id_inscripcion bigint PRIMARY KEY REFERENCES servicios_educativos.inscripcion_curso (id_inscripcion) ON DELETE CASCADE,
  fecha date NOT NULL,
  ingreso timestamp NOT NULL,
  clases_antes integer NOT NULL DEFAULT 0 CHECK (clases_antes >= 0),
  clases integer,
  de integer,
  precio_del_curso numeric(12,2),
  CONSTRAINT ck_ingreso_propuesta CHECK (num_nonnulls(clases, de) IN (0, 2) AND (de IS NULL OR (de > 0 AND clases BETWEEN 0 AND de)))
);
COMMENT ON TABLE servicios_educativos.inscripcion_ingreso IS
  'Desde cuándo está el alumno en su grupo, a hora de La Paz, y cuántas clases le tocaban entonces. Vale mientras `fecha` sea la de su inscripción.';
COMMENT ON COLUMN servicios_educativos.inscripcion_ingreso.clases_antes IS 'Clases que ya tuvo en los grupos de los que vino.';
COMMENT ON COLUMN servicios_educativos.inscripcion_ingreso.clases IS 'De las `de` del curso, las que le tocaban al matricularse. Iguales: todas.';
SELECT seguridad.fn_auditar_tabla('servicios_educativos.inscripcion_ingreso');

INSERT INTO servicios_educativos.inscripcion_ingreso (id_inscripcion, fecha, ingreso)
SELECT i.id_inscripcion, i.fecha_inscripcion, date_trunc('second', i.fecha_registro AT TIME ZONE 'America/La_Paz')
  FROM servicios_educativos.inscripcion_curso i
 WHERE (i.fecha_registro AT TIME ZONE 'America/La_Paz')::date = i.fecha_inscripcion AND i.grupo_desde IS NULL
ON CONFLICT (id_inscripcion) DO NOTHING;
