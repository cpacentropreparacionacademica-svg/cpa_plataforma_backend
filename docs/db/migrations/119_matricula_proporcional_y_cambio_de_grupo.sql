-- 119_matricula_proporcional_y_cambio_de_grupo.sql
-- Propósito:
--   * Quien entra a un curso empezado, o cuyo curso se cancela a la mitad, puede pagar en proporción a las clases
--     que le tocan. `precio` pasa a ser lo que le corresponde a él, y aquí queda de cuántas clases salió.
--   * Pasar a otro grupo del mismo curso y precio conserva la matrícula y su cobro.
--
-- Datos: no cambia nada. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.inscripcion_curso'], 'ACCESS EXCLUSIVE');

ALTER TABLE servicios_educativos.inscripcion_curso
  ADD COLUMN IF NOT EXISTS proporcional_clases integer,
  ADD COLUMN IF NOT EXISTS proporcional_de integer,
  ADD COLUMN IF NOT EXISTS grupo_desde date;
ALTER TABLE servicios_educativos.inscripcion_curso DROP CONSTRAINT IF EXISTS ck_inscripcion_curso_proporcional;
ALTER TABLE servicios_educativos.inscripcion_curso ADD CONSTRAINT ck_inscripcion_curso_proporcional CHECK (
  num_nonnulls(proporcional_clases, proporcional_de) IN (0, 2)
  AND (proporcional_de IS NULL OR (proporcional_clases >= 0 AND proporcional_clases < proporcional_de)));
COMMENT ON COLUMN servicios_educativos.inscripcion_curso.proporcional_clases IS
  'Clases que le tocan, de las `proporcional_de` del curso, cuando su precio se fijó en proporción. Nulo: precio entero.';
COMMENT ON COLUMN servicios_educativos.inscripcion_curso.grupo_desde IS
  'Desde cuándo está en este grupo, si vino de otro. Nulo: desde que se matriculó.';

-- Igual que en la 100, con la proporción protegida y el cambio de grupo.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_proteger_matricula()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_numero text;
BEGIN
  -- El precio, la rebaja y la decisión de no cobrar solo los escribe el proceso de matrícula.
  IF TG_OP <> 'DELETE' AND COALESCE(current_setting('cpa.matricula_motor', true), '') <> 'si' AND (CASE TG_OP
       WHEN 'INSERT' THEN num_nonnulls(NEW.precio, NEW.descuento_monto, NEW.sin_cobro_motivo) > 0
       ELSE (NEW.precio, NEW.descuento_monto, NEW.descuento_motivo, NEW.descuento_motivo_codigo, NEW.descuento_por,
                 NEW.descuento_en, NEW.descuento_por_autorizar, NEW.descuento_autorizado, NEW.descuento_rechazado,
                 NEW.descuento_resuelto_por, NEW.descuento_resuelto_en, NEW.descuento_resuelto_motivo,
                 NEW.sin_cobro_motivo, NEW.sin_cobro_por, NEW.sin_cobro_en, NEW.proporcional_clases, NEW.proporcional_de)
            IS DISTINCT FROM
            (OLD.precio, OLD.descuento_monto, OLD.descuento_motivo, OLD.descuento_motivo_codigo, OLD.descuento_por,
                 OLD.descuento_en, OLD.descuento_por_autorizar, OLD.descuento_autorizado, OLD.descuento_rechazado,
                 OLD.descuento_resuelto_por, OLD.descuento_resuelto_en, OLD.descuento_resuelto_motivo,
                 OLD.sin_cobro_motivo, OLD.sin_cobro_por, OLD.sin_cobro_en, OLD.proporcional_clases, OLD.proporcional_de) END) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_matricula_con_cobro',
      MESSAGE = 'El precio y el cobro de una matrícula se cambian desde la matrícula, no editando sus datos.';
  END IF;
  IF TG_OP = 'INSERT' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.id_estudiante, NEW.id_curso_version) IS NOT DISTINCT FROM (OLD.id_estudiante, OLD.id_curso_version)
     AND (lower(COALESCE(NEW.estado_registro, 'activo')) = 'activo' OR lower(COALESCE(OLD.estado_registro, 'activo')) <> 'activo') THEN
    RETURN NEW;
  END IF;
  -- Pasar a otro grupo del mismo curso y precio conserva el cobro. Solo lo hace la matrícula, que lo comprueba.
  IF TG_OP = 'UPDATE' AND COALESCE(current_setting('cpa.matricula_grupo', true), '') = 'si' AND NEW.id_estudiante = OLD.id_estudiante
     AND lower(COALESCE(NEW.estado_registro, 'activo')) = 'activo' AND (SELECT count(DISTINCT v.id_producto_educativo) = 1
           FROM servicios_educativos.curso_version v WHERE v.id_curso_version IN (NEW.id_curso_version, OLD.id_curso_version)) THEN
    RETURN NEW;
  END IF;
  SELECT d.numero INTO v_numero FROM contabilidad.declaracion_cobro d
   WHERE d.id_inscripcion = OLD.id_inscripcion AND d.estado <> 'RETIRADA';
  IF v_numero IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_matricula_con_cobro',
      MESSAGE = format('Esta matrícula tiene el cobro %s: anúlala desde la matrícula para que también se deshaga su cobro.', v_numero);
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $fn$;
