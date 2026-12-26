-- 046_clase_en_un_aula.sql
-- Propósito:
--   Una clase, por hora o de curso, se dicta en un AULA. La referencia admitía cualquier espacio,
--   también una tienda o una oficina.
--
-- Excepción: si la instalación no tiene ningún aula activa no hay qué elegir, y exigirla dejaría
-- sin registrar clases. La regla empieza a valer cuando se crea la primera.
--
-- Datos: no modifica filas. Las clases anteriores en otro tipo de espacio se avisan, se
-- conservan y se pueden cerrar, anular o corregir; la regla se exige al crear una clase o al
-- cambiarla de espacio. Idempotente.

-- Con la API en marcha se espera el turno sin trabar a nadie. La función nace en la 050: en una
-- base nueva, donde esta migración corre antes, todavía no hay a quién esperar.
DO $do$
BEGIN
  IF to_regprocedure('infraestructura.fn_bloquear_para_migrar(text[], text)') IS NOT NULL THEN
    PERFORM infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.clase_por_hora', 'servicios_educativos.clase_curso'], 'SHARE ROW EXCLUSIVE');
  END IF;
END $do$;

CREATE OR REPLACE FUNCTION servicios_educativos.fn_exigir_aula()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog' AS $fn$
BEGIN
  -- Un espacio inexistente lo rechaza la clave foránea.
  IF EXISTS (SELECT 1 FROM infraestructura.espacio e WHERE e.id_espacio = NEW.id_aula AND e.tipo <> 'AULA')
     AND EXISTS (SELECT 1 FROM infraestructura.espacio e
                  WHERE e.tipo = 'AULA' AND lower(COALESCE(e.estado_registro, 'activo')) = 'activo') THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_clase_en_aula', COLUMN = 'id_aula',
      MESSAGE = 'El espacio elegido no es un aula. Elige un aula para la clase.';
  END IF;
  RETURN NEW;
END $fn$;

CREATE OR REPLACE TRIGGER trg_exigir_aula_al_crear BEFORE INSERT ON servicios_educativos.clase_por_hora
  FOR EACH ROW EXECUTE FUNCTION servicios_educativos.fn_exigir_aula();
CREATE OR REPLACE TRIGGER trg_exigir_aula_al_cambiar BEFORE UPDATE ON servicios_educativos.clase_por_hora
  FOR EACH ROW WHEN (NEW.id_aula IS DISTINCT FROM OLD.id_aula)
  EXECUTE FUNCTION servicios_educativos.fn_exigir_aula();

CREATE OR REPLACE TRIGGER trg_exigir_aula_al_crear BEFORE INSERT ON servicios_educativos.clase_curso
  FOR EACH ROW WHEN (NEW.id_aula IS NOT NULL) EXECUTE FUNCTION servicios_educativos.fn_exigir_aula();
CREATE OR REPLACE TRIGGER trg_exigir_aula_al_cambiar BEFORE UPDATE ON servicios_educativos.clase_curso
  FOR EACH ROW WHEN (NEW.id_aula IS NOT NULL AND NEW.id_aula IS DISTINCT FROM OLD.id_aula)
  EXECUTE FUNCTION servicios_educativos.fn_exigir_aula();

DO $do$
DECLARE
  v_previas bigint;
BEGIN
  SELECT count(*) INTO v_previas
    FROM (SELECT id_aula FROM servicios_educativos.clase_por_hora
          UNION ALL SELECT id_aula FROM servicios_educativos.clase_curso) c
    JOIN infraestructura.espacio e ON e.id_espacio = c.id_aula
   WHERE e.tipo <> 'AULA';
  IF v_previas > 0 THEN
    RAISE WARNING 'Hay % clase(s) registradas en un espacio que no es aula. No se modificaron: ver las consultas 15 y 17 del diagnóstico.', v_previas;
  END IF;
END $do$;
