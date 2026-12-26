-- 043_tutor_de_la_clase_de_curso.sql
-- Propósito:
--   `clase_curso.id_tutor` apuntaba a la vez a la ficha de tutor y a la de empleado: una clase
--   con tutor solo se guardaba si ambos números coincidían por casualidad. Queda la de tutor,
--   que es la que usa todo el sistema.
--
-- Convivencia: la migración 052 retira la misma referencia con DROP ... IF EXISTS. El
-- resultado es el mismo en cualquier orden.
--
-- Datos: no modifica filas. Toda clase guardada ya cumple la referencia que queda. Idempotente.

-- Con la API en marcha se espera el turno sin trabar a nadie. La función nace en la 050: en una
-- base nueva, donde esta migración corre antes, todavía no hay a quién esperar.
DO $do$
BEGIN
  IF to_regprocedure('infraestructura.fn_bloquear_para_migrar(text[], text)') IS NOT NULL THEN
    PERFORM infraestructura.fn_bloquear_para_migrar(ARRAY['persona.persona_tutor', 'administracion.empleado', 'servicios_educativos.clase_curso'], 'ACCESS EXCLUSIVE');
  END IF;
END $do$;

DO $do$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.conname
      FROM pg_constraint c
     WHERE c.conrelid = 'servicios_educativos.clase_curso'::regclass
       AND c.contype = 'f'
       AND c.confrelid = 'administracion.empleado'::regclass
       AND c.conkey = ARRAY[(SELECT a.attnum FROM pg_attribute a
                              WHERE a.attrelid = c.conrelid AND a.attname = 'id_tutor')]
  LOOP
    EXECUTE format('ALTER TABLE servicios_educativos.clase_curso DROP CONSTRAINT %I', r.conname);
  END LOOP;

  -- Sin ninguna de las dos se podría anotar un tutor inexistente.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'servicios_educativos.clase_curso'::regclass AND contype = 'f'
                    AND confrelid = 'persona.persona_tutor'::regclass) THEN
    ALTER TABLE servicios_educativos.clase_curso
      ADD CONSTRAINT fk_clase_curso_tutor FOREIGN KEY (id_tutor)
      REFERENCES persona.persona_tutor (id_tutor) ON DELETE SET NULL;
  END IF;
END $do$;
