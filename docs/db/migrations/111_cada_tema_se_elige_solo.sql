-- 111_cada_tema_se_elige_solo.sql
-- Propósito:
--   Un tema se puede elegir sin subtema si tiene su fila con subtema `General`. La 112 las agrega a los
--   temas que ya hay; esto, a los que se crean, se reactivan o cambian de nombre después, venga de donde
--   venga el cambio.
--
--   * Al terminar la transacción, no en cada fila: una carga puede traer ella misma la fila general.
--   * Si la fila existe no se toca, tampoco si alguien la dio de baja.
--   * El catálogo se escribe de a uno: dos cargas con los mismos temas en distinto orden se esperan.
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

-- Lee la fila como quedó, no como estaba al anotarse. La que agrega ya es `General`: no se llama a sí misma.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_tema_sin_subtema()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  INSERT INTO servicios_educativos.materia_tree (nombre, tema, subtema, id_usuario)
  SELECT m.nombre, m.tema, 'General', COALESCE(m.id_usuario_modificacion, m.id_usuario)
    FROM servicios_educativos.materia_tree m
   WHERE m.id_tree = NEW.id_tree AND m.estado_registro IS NOT FALSE AND m.tema <> 'General' AND m.subtema <> 'General'
  ON CONFLICT (nombre, tema, subtema) DO NOTHING;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_tema_sin_subtema ON servicios_educativos.materia_tree;
CREATE CONSTRAINT TRIGGER trg_tema_sin_subtema
  AFTER INSERT OR UPDATE OF nombre, tema, subtema, estado_registro ON servicios_educativos.materia_tree
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.estado_registro IS NOT FALSE AND NEW.tema <> 'General' AND NEW.subtema <> 'General')
  EXECUTE FUNCTION servicios_educativos.fn_tema_sin_subtema();
