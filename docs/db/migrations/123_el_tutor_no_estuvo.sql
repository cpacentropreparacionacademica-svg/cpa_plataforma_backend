-- 123_el_tutor_no_estuvo.sql
-- Propósito: a una clase de curso no vino ningún alumno y el tutor tampoco. Coordinación lo responde con su motivo:
-- deja de estar pendiente, no se paga y queda quién lo dijo. Se corrige mientras la clase no esté en un pago.
--
-- Vale mientras la clase siga con ese tutor y sin darse. Datos: no cambia nada. Idempotente.

CREATE TABLE IF NOT EXISTS servicios_educativos.clase_curso_sin_tutor (
  id_clase_curso bigint PRIMARY KEY REFERENCES servicios_educativos.clase_curso (id_clase_curso) ON DELETE CASCADE,
  id_tutor bigint NOT NULL,
  motivo varchar(200) NOT NULL CHECK (btrim(motivo) <> ''),
  id_usuario bigint NOT NULL,
  momento timestamptz NOT NULL
);
COMMENT ON TABLE servicios_educativos.clase_curso_sin_tutor IS
  'Coordinación respondió que el tutor no estuvo en una clase de curso a la que no vino ningún alumno: no se paga.';
SELECT seguridad.fn_auditar_tabla('servicios_educativos.clase_curso_sin_tutor');
