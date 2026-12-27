-- 111_cada_tema_se_elige_solo.sql
-- Propósito:
--   Un tema se puede elegir sin subtema si tiene su fila con subtema `General`. La 112 las agrega a los
--   temas que ya hay; esto, a los que se crean, se reactivan o cambian de nombre después, venga de donde
--   venga el cambio.
--
--   * Al terminar la transacción, no en cada fila: una carga puede traer ella misma la fila general.
--   * Si la fila existe no se toca, tampoco si alguien la dio de baja.
--   * Si un tema cambia de nombre y el anterior queda sin subtemas activos, su fila general cambia con él.
--   * El catálogo se escribe de a uno: dos cargas con los mismos temas en distinto orden se esperan.
--
--   Cuando el nombre nuevo ya tiene fila general, queda una sola activa:
--   * Si la que ya está no la usa nadie (la de un cambio a medias, fila por fila), se borra y la anterior
--     ocupa su lugar: las clases y tarifas siguen en la misma fila.
--   * Si está en uso o de baja, se queda, y la anterior pasa a baja con su nombre. Las clases que la usan la
--     conservan: el historial no se reescribe. Sus tarifas pasan a la que queda, salvo que esta ya tenga una
--     desde el mismo día.
--   Cambiar a mano la fila general da lo mismo, en vez de fallar por duplicada.
--
-- No depende de la 112 ni ella de esto: sirven en cualquier orden. Convive con la versión anterior de la API.
-- Datos: no modifica filas. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.materia_tree'], 'SHARE ROW EXCLUSIVE');

CREATE OR REPLACE FUNCTION servicios_educativos.fn_materia_tree_turno()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('servicios_educativos.materia_tree', 0));
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_materia_tree_turno
  BEFORE INSERT OR UPDATE ON servicios_educativos.materia_tree
  FOR EACH STATEMENT EXECUTE FUNCTION servicios_educativos.fn_materia_tree_turno();

-- La fila general de un tema toma un nombre que ya tiene la suya.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_tema_general_unica()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_otra bigint;
  v_activa boolean;
BEGIN
  SELECT id_tree, estado_registro IS NOT FALSE INTO v_otra, v_activa
    FROM servicios_educativos.materia_tree
   WHERE nombre = NEW.nombre AND tema = NEW.tema AND subtema = 'General' AND id_tree <> NEW.id_tree FOR UPDATE;
  IF NOT FOUND THEN RETURN NEW; END IF;

  IF v_activa AND NEW.estado_registro IS NOT FALSE THEN
    -- Quien sabe si alguien la usa son las llaves foráneas, también las que se agreguen después.
    BEGIN
      DELETE FROM servicios_educativos.materia_tree WHERE id_tree = v_otra;
      RETURN NEW;
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
  END IF;

  UPDATE servicios_educativos.tarifa_clase t
     SET id_materia_tree = v_otra, id_usuario_modificacion = NEW.id_usuario_modificacion
   WHERE t.id_materia_tree = NEW.id_tree AND LOWER(t.estado_registro) = 'activo'
     AND NOT EXISTS (SELECT 1 FROM servicios_educativos.tarifa_clase o
                      WHERE o.id_materia_tree = v_otra AND o.vigente_desde = t.vigente_desde
                        AND LOWER(o.estado_registro) = 'activo');
  NEW.nombre := OLD.nombre;
  NEW.tema := OLD.tema;
  NEW.estado_registro := false;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_tema_general_unica
  BEFORE UPDATE OF nombre, tema ON servicios_educativos.materia_tree FOR EACH ROW
  WHEN (OLD.subtema = 'General' AND NEW.subtema = 'General' AND OLD.tema <> 'General' AND NEW.tema <> 'General'
        AND (OLD.nombre, OLD.tema) IS DISTINCT FROM (NEW.nombre, NEW.tema))
  EXECUTE FUNCTION servicios_educativos.fn_tema_general_unica();

-- Lee la fila como quedó, no como estaba al anotarse. La que agrega ya es `General`: no se llama a sí misma.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_tema_sin_subtema()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_fila servicios_educativos.materia_tree;
BEGIN
  SELECT * INTO v_fila FROM servicios_educativos.materia_tree
   WHERE id_tree = NEW.id_tree AND estado_registro IS NOT FALSE AND tema <> 'General' AND subtema <> 'General';
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF TG_OP = 'UPDATE' AND OLD.tema <> 'General' AND (OLD.nombre, OLD.tema) <> (v_fila.nombre, v_fila.tema)
     AND NOT EXISTS (SELECT 1 FROM servicios_educativos.materia_tree
                      WHERE nombre = OLD.nombre AND tema = OLD.tema AND subtema <> 'General'
                        AND estado_registro IS NOT FALSE) THEN
    -- Una que ya estaba de baja solo cambia de nombre si el nuevo está libre.
    UPDATE servicios_educativos.materia_tree g
       SET nombre = v_fila.nombre, tema = v_fila.tema,
           id_usuario_modificacion = COALESCE(v_fila.id_usuario_modificacion, v_fila.id_usuario)
     WHERE g.nombre = OLD.nombre AND g.tema = OLD.tema AND g.subtema = 'General'
       AND (g.estado_registro IS NOT FALSE
            OR NOT EXISTS (SELECT 1 FROM servicios_educativos.materia_tree o
                            WHERE o.nombre = v_fila.nombre AND o.tema = v_fila.tema AND o.subtema = 'General'));
  END IF;

  INSERT INTO servicios_educativos.materia_tree (nombre, tema, subtema, id_usuario)
  VALUES (v_fila.nombre, v_fila.tema, 'General', COALESCE(v_fila.id_usuario_modificacion, v_fila.id_usuario))
  ON CONFLICT (nombre, tema, subtema) DO NOTHING;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_tema_sin_subtema ON servicios_educativos.materia_tree;
CREATE CONSTRAINT TRIGGER trg_tema_sin_subtema
  AFTER INSERT OR UPDATE OF nombre, tema, subtema, estado_registro ON servicios_educativos.materia_tree
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.estado_registro IS NOT FALSE AND NEW.tema <> 'General' AND NEW.subtema <> 'General')
  EXECUTE FUNCTION servicios_educativos.fn_tema_sin_subtema();
