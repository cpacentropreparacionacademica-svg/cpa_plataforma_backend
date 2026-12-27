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
--     conservan: el historial no se reescribe. Cambiar a mano la fila general hacia una así falla por duplicada.
--
--   El precio por hora es de la materia, y renombrar o mover filas no lo cambia, ni a mitad de camino:
--   * Si la materia anterior sigue, sus tarifas se quedan en ella, en otra fila activa. Si la nueva no existía,
--     nace con una copia: es la misma materia que se está renombrando, o un tema suyo que se separa.
--   * Al pasar la última fila, las tarifas van con ella y las copias sobran. Si la materia ya existía con otro
--     precio, vale el de esa y las que llegan pasan a baja.
--   * El precio y las fechas de una tarifa nunca se tocan. Si la materia tiene dos desde el mismo día y el
--     cambio haría valer la otra, se rechaza.
--
-- No depende de la 112 ni ella de esto: sirven en cualquier orden. Convive con la versión anterior de la API.
-- Datos: no modifica filas. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.materia_tree'], 'SHARE ROW EXCLUSIVE');

CREATE OR REPLACE FUNCTION servicios_educativos.fn_materia_tree_turno()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('servicios_educativos.materia_tree', 0));
  -- Antes de tocar filas: nadie cambia una tarifa mientras se decide a dónde va. Leerlas y agendar no espera.
  IF TG_OP = 'UPDATE' THEN LOCK TABLE servicios_educativos.tarifa_clase IN SHARE ROW EXCLUSIVE MODE; END IF;
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_materia_tree_turno
  BEFORE INSERT OR UPDATE ON servicios_educativos.materia_tree
  FOR EACH STATEMENT EXECUTE FUNCTION servicios_educativos.fn_materia_tree_turno();

-- El precio de una materia en cada fecha, como `fn_tarifa_clase`, contando a `p_fila` con el nombre que tendrá.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_precios_de_la_materia(
  p_materia text, p_fila bigint, p_nombre text, p_general boolean, p_fechas date[]
) RETURNS numeric[] LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT array_agg((
    SELECT t.precio_hora
      FROM servicios_educativos.tarifa_clase t
      JOIN servicios_educativos.materia_tree m ON m.id_tree = t.id_materia_tree
     WHERE LOWER(COALESCE(t.estado_registro, 'activo')) = 'activo'
       AND t.vigente_desde <= f AND COALESCE(t.vigente_hasta, f) >= f
       AND CASE WHEN m.id_tree = p_fila THEN p_nombre ELSE m.nombre END = p_materia
     ORDER BY t.vigente_desde DESC,
              CASE WHEN m.id_tree = p_fila THEN p_general ELSE m.tema = 'General' AND m.subtema = 'General' END DESC,
              t.id_tarifa_clase DESC
     LIMIT 1) ORDER BY f)
    FROM unnest(p_fechas) f
$fn$;

-- Las tarifas de una fila pasan a otra activa de esa materia, con preferencia por la general. Dos desde el
-- mismo día no van a una misma fila, ni a la general, que ganaría. La que no tiene a dónde ir, se queda.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_tarifas_a_otra_fila(p_fila bigint, p_materia text, p_usuario bigint)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  t record;
  v_destino bigint;
BEGIN
  FOR t IN SELECT id_tarifa_clase AS id, vigente_desde AS desde,
                  LOWER(COALESCE(estado_registro, 'activo')) = 'activo' AS activa
             FROM servicios_educativos.tarifa_clase WHERE id_materia_tree = p_fila ORDER BY id_tarifa_clase LOOP
    SELECT m.id_tree INTO v_destino
      FROM servicios_educativos.materia_tree m
     WHERE m.nombre = p_materia AND m.id_tree <> p_fila AND m.estado_registro IS NOT FALSE
       AND NOT (t.activa AND EXISTS (
             SELECT 1 FROM servicios_educativos.tarifa_clase o
               JOIN servicios_educativos.materia_tree d ON d.id_tree = o.id_materia_tree
              WHERE o.vigente_desde = t.desde AND LOWER(COALESCE(o.estado_registro, 'activo')) = 'activo'
                AND o.id_tarifa_clase <> t.id
                AND (d.id_tree = m.id_tree OR (d.nombre = p_materia AND m.tema = 'General' AND m.subtema = 'General'))))
     ORDER BY (m.tema = 'General' AND m.subtema = 'General') DESC, (m.subtema = 'General') DESC, m.id_tree
     LIMIT 1;
    IF FOUND THEN
      UPDATE servicios_educativos.tarifa_clase
         SET id_materia_tree = v_destino, id_usuario_modificacion = p_usuario WHERE id_tarifa_clase = t.id;
    END IF;
  END LOOP;
END $fn$;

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
      -- Puede haber sido la única de su materia, que aun así ya existía y tiene su precio: lo lee la siguiente.
      IF NEW.nombre <> OLD.nombre THEN PERFORM set_config('cpa.materia_ya_estaba', NEW.id_tree::text, true); END IF;
      RETURN NEW;
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
  END IF;
  -- A mano, la persona se entera de que ya existe. Solo se unen cuando el cambio llega desde sus subtemas.
  IF pg_trigger_depth() < 2 THEN RETURN NEW; END IF;

  PERFORM servicios_educativos.fn_tarifas_a_otra_fila(OLD.id_tree, OLD.nombre, NEW.id_usuario_modificacion);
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

-- Va después de la anterior (los disparadores corren por orden de nombre), que puede dejar la fila donde estaba.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_tema_tarifas()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_general constant boolean := NEW.tema = 'General' AND NEW.subtema = 'General';
  v_era_general constant boolean := OLD.tema = 'General' AND OLD.subtema = 'General';
  v_cambia constant boolean := NEW.nombre <> OLD.nombre;
  v_fechas date[];
  v_anterior numeric[];
  v_nueva numeric[];
  v_sigue boolean;
  v_habia boolean;
  v_ya_estaba constant boolean := COALESCE(current_setting('cpa.materia_ya_estaba', true), '') = OLD.id_tree::text;
  t record;
BEGIN
  PERFORM set_config('cpa.materia_ya_estaba', '', true);
  -- El precio solo puede cambiar donde empieza o después de donde termina una tarifa.
  SELECT array_agg(DISTINCT f) INTO v_fechas
    FROM servicios_educativos.tarifa_clase x
    JOIN servicios_educativos.materia_tree m ON m.id_tree = x.id_materia_tree
   CROSS JOIN LATERAL (VALUES (x.vigente_desde), (x.vigente_hasta + 1)) AS v (f)
   WHERE m.nombre IN (OLD.nombre, NEW.nombre) AND f IS NOT NULL
     AND LOWER(COALESCE(x.estado_registro, 'activo')) = 'activo';
  IF v_fechas IS NULL THEN RETURN NEW; END IF;
  v_anterior := servicios_educativos.fn_precios_de_la_materia(OLD.nombre, OLD.id_tree, OLD.nombre, v_era_general, v_fechas);
  v_nueva := servicios_educativos.fn_precios_de_la_materia(NEW.nombre, OLD.id_tree, OLD.nombre, v_era_general, v_fechas);

  SELECT COALESCE(bool_or(nombre = OLD.nombre), false), COALESCE(bool_or(nombre = NEW.nombre), false) OR v_ya_estaba
    INTO v_sigue, v_habia
    FROM servicios_educativos.materia_tree
   WHERE nombre IN (OLD.nombre, NEW.nombre) AND id_tree <> OLD.id_tree AND estado_registro IS NOT FALSE;

  IF v_cambia AND NOT v_habia AND NEW.estado_registro IS NOT FALSE THEN
    v_nueva := v_anterior;
    -- Lo que hubiera de una materia de ese nombre ya dada de baja no le pone precio a esta.
    UPDATE servicios_educativos.tarifa_clase x
       SET estado_registro = 'Inactivo', id_usuario_modificacion = NEW.id_usuario_modificacion
      FROM servicios_educativos.materia_tree m
     WHERE m.id_tree = x.id_materia_tree AND m.nombre = NEW.nombre
       AND LOWER(COALESCE(x.estado_registro, 'activo')) = 'activo';
  END IF;

  IF v_cambia AND v_sigue THEN
    PERFORM servicios_educativos.fn_tarifas_a_otra_fila(OLD.id_tree, OLD.nombre, NEW.id_usuario_modificacion);
    IF NOT v_habia AND NEW.estado_registro IS NOT FALSE THEN
      INSERT INTO servicios_educativos.tarifa_clase
        (id_materia_tree, precio_hora, vigente_desde, vigente_hasta, observaciones, id_usuario_creador)
      SELECT DISTINCT ON (x.vigente_desde) OLD.id_tree, x.precio_hora, x.vigente_desde, x.vigente_hasta, x.observaciones,
             NEW.id_usuario_modificacion
        FROM servicios_educativos.tarifa_clase x
        JOIN servicios_educativos.materia_tree m ON m.id_tree = x.id_materia_tree
       WHERE m.nombre = OLD.nombre AND LOWER(COALESCE(x.estado_registro, 'activo')) = 'activo'
       ORDER BY x.vigente_desde, (m.tema = 'General' AND m.subtema = 'General') DESC, x.id_tarifa_clase DESC
      ON CONFLICT DO NOTHING;
    END IF;
  ELSIF v_cambia AND NOT v_habia THEN
    -- Es la materia entera: vienen también las que estaban en filas de baja.
    UPDATE servicios_educativos.tarifa_clase x
       SET id_materia_tree = OLD.id_tree, id_usuario_modificacion = NEW.id_usuario_modificacion
      FROM servicios_educativos.materia_tree m
     WHERE m.id_tree = x.id_materia_tree AND m.nombre = OLD.nombre AND m.id_tree <> OLD.id_tree
       AND LOWER(COALESCE(x.estado_registro, 'activo')) = 'activo'
       AND NOT EXISTS (SELECT 1 FROM servicios_educativos.tarifa_clase o
                         JOIN servicios_educativos.materia_tree d ON d.id_tree = o.id_materia_tree
                        WHERE d.nombre = OLD.nombre AND o.id_tarifa_clase <> x.id_tarifa_clase
                          AND o.vigente_desde = x.vigente_desde
                          AND LOWER(COALESCE(o.estado_registro, 'activo')) = 'activo');
  ELSIF v_cambia THEN
    -- La última fila llega a una materia que ya tiene su precio. De dos tarifas iguales queda la más antigua.
    FOR t IN SELECT x.id_tarifa_clase AS id, o.id_tarifa_clase AS igual
               FROM servicios_educativos.tarifa_clase x
               LEFT JOIN LATERAL (
                 SELECT c.id_tarifa_clase FROM servicios_educativos.tarifa_clase c
                   JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
                  WHERE m.nombre = NEW.nombre AND m.id_tree <> OLD.id_tree AND c.vigente_desde = x.vigente_desde
                    AND c.vigente_hasta IS NOT DISTINCT FROM x.vigente_hasta AND c.precio_hora = x.precio_hora
                    AND LOWER(COALESCE(c.estado_registro, 'activo')) = 'activo'
                  ORDER BY c.id_tarifa_clase LIMIT 1) o ON true
              WHERE x.id_materia_tree = OLD.id_tree AND LOWER(COALESCE(x.estado_registro, 'activo')) = 'activo'
              ORDER BY x.id_tarifa_clase LOOP
      IF t.igual > t.id THEN
        BEGIN
          DELETE FROM servicios_educativos.tarifa_clase WHERE id_tarifa_clase = t.igual;
          CONTINUE;
        EXCEPTION WHEN foreign_key_violation THEN NULL;
        END;
      END IF;
      UPDATE servicios_educativos.tarifa_clase
         SET estado_registro = 'Inactivo', id_usuario_modificacion = NEW.id_usuario_modificacion
       WHERE id_tarifa_clase = t.id;
    END LOOP;
  END IF;

  IF (v_sigue AND v_anterior IS DISTINCT FROM servicios_educativos.fn_precios_de_la_materia(
        OLD.nombre, OLD.id_tree, NEW.nombre, v_general, v_fechas))
     OR ((v_habia OR NEW.estado_registro IS NOT FALSE)
         AND v_nueva IS DISTINCT FROM servicios_educativos.fn_precios_de_la_materia(
        NEW.nombre, OLD.id_tree, NEW.nombre, v_general, v_fechas)) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_precio_de_la_materia',
      MESSAGE = 'Una de estas materias tiene dos tarifas desde el mismo día y este cambio modificaría su precio. '
        'Deja una sola y vuelve a intentarlo.';
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_tema_tarifas
  BEFORE UPDATE OF nombre, tema, subtema ON servicios_educativos.materia_tree FOR EACH ROW
  WHEN (NEW.nombre <> OLD.nombre
        OR (NEW.tema = 'General' AND NEW.subtema = 'General') <> (OLD.tema = 'General' AND OLD.subtema = 'General'))
  EXECUTE FUNCTION servicios_educativos.fn_tema_tarifas();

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
