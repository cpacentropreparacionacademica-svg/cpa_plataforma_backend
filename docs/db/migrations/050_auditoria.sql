-- 050_auditoria.sql
-- Propósito:
--   Registro de auditoría: quién, cuándo, desde dónde, qué hizo, sobre qué registro y con
--   qué valores antes y después.
--
-- Cómo funciona:
--   * Un trigger por tabla de negocio escribe en `seguridad.auditoria` dentro de la MISMA
--     transacción del cambio: si el cambio se deshace, su rastro también. Cubre el CRUD, las
--     importaciones, los procesos contables, los scripts y el SQL directo.
--   * La API declara quién está detrás en `cpa.contexto` (JSON) antes de usar cada conexión.
--     Sin ese dato, la fila queda con origen BASE y el usuario de PostgreSQL.
--   * De una edición se guardan solo los campos que cambiaron.
--   * Claves, hashes y tokens nunca se guardan: queda la marca `clave_cambiada`.
--   * Solo se agrega. Editar, borrar o vaciar la tabla es un error. La única salida es
--     `seguridad.fn_auditoria_depurar`, que respeta los meses de retención y deja constancia.
--
-- Una tabla nueva se incorpora con: SELECT seguridad.fn_auditar_tabla('esquema.tabla');
-- `test/etapa2/auditoria.spec.ts` falla si alguna tabla de negocio queda fuera.
--
-- `seguridad.action_log` (sin uso) se conserva. Idempotente. No modifica datos.

-- La API sigue atendiendo mientras se migra. Quien crea triggers en muchas tablas puede quedar
-- en interbloqueo con una operación en curso y abortar el despliegue. Esta función toma todos
-- los bloqueos antes de empezar; si no puede, los suelta y reintenta. Espera menos que
-- `deadlock_timeout` (1 s) para ceder siempre ella y nunca la operación de una persona.
CREATE OR REPLACE FUNCTION infraestructura.fn_bloquear_para_migrar(p_tablas text[], p_modo text)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_previo text := current_setting('lock_timeout');
  v_limite timestamptz := clock_timestamp() + interval '40 seconds';
BEGIN
  IF p_modo NOT IN ('SHARE ROW EXCLUSIVE', 'ACCESS EXCLUSIVE') THEN
    RAISE EXCEPTION 'Modo de bloqueo no admitido: %', p_modo;
  END IF;
  PERFORM set_config('lock_timeout', '700ms', true);
  LOOP
    BEGIN
      EXECUTE format('LOCK TABLE %s IN %s MODE',
        (SELECT string_agg(t::regclass::text, ', ' ORDER BY orden) FROM unnest(p_tablas) WITH ORDINALITY AS u(t, orden)), p_modo);
      EXIT;
    EXCEPTION WHEN lock_not_available OR deadlock_detected THEN
      IF clock_timestamp() > v_limite THEN RAISE; END IF;
      PERFORM pg_sleep(0.1 + random() * 0.4);
    END;
  END LOOP;
  PERFORM set_config('lock_timeout', v_previo, true);
END $fn$;
REVOKE ALL ON FUNCTION infraestructura.fn_bloquear_para_migrar(text[], text) FROM PUBLIC;

SELECT infraestructura.fn_bloquear_para_migrar(array_agg(format('%I.%I', schemaname, tablename) ORDER BY
         array_position(ARRAY['persona', 'servicios_educativos', 'inventario', 'contabilidad'], schemaname::text), tablename),
         'SHARE ROW EXCLUSIVE')
  FROM pg_tables
 WHERE schemaname IN ('administracion', 'contabilidad', 'deuda', 'infraestructura', 'inventario', 'persona',
                      'seguridad', 'servicios_educativos', 'societario')
   AND format('%s.%s', schemaname, tablename) NOT IN ('infraestructura.schema_migrations', 'seguridad.auditoria');

CREATE TABLE IF NOT EXISTS seguridad.auditoria (
  id_auditoria bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  fecha        timestamptz NOT NULL DEFAULT clock_timestamp(),
  origen       text        NOT NULL DEFAULT 'BASE' CHECK (origen IN ('API', 'BASE')),
  id_usuario   bigint,
  usuario      text,
  id_sesion    bigint,
  ip           text,
  dispositivo  text,
  solicitud    text,
  operacion    text,
  accion       text        NOT NULL CHECK (accion ~ '^[A-Z_]{3,40}$'),
  tabla        text,
  registro     text,
  antes        jsonb,
  despues      jsonb,
  detalle      jsonb,
  transaccion  bigint      NOT NULL DEFAULT (pg_current_xact_id()::text::bigint)
);

COMMENT ON TABLE seguridad.auditoria IS 'Quién hizo qué, cuándo y desde dónde. Solo se agrega (migración 050).';
COMMENT ON COLUMN seguridad.auditoria.registro IS 'Clave primaria del registro; si es compuesta, separada por «/».';
COMMENT ON COLUMN seguridad.auditoria.transaccion IS 'Agrupa los cambios que se guardaron juntos.';
COMMENT ON COLUMN seguridad.auditoria.solicitud IS 'X-Request-Id de la petición.';

-- Sin claves foráneas a propósito: el rastro sobrevive a lo que describe.
CREATE INDEX IF NOT EXISTS ix_auditoria_fecha ON seguridad.auditoria (fecha DESC);
CREATE INDEX IF NOT EXISTS ix_auditoria_registro ON seguridad.auditoria (tabla, registro, id_auditoria DESC);
CREATE INDEX IF NOT EXISTS ix_auditoria_usuario ON seguridad.auditoria (id_usuario, id_auditoria DESC);

CREATE TABLE IF NOT EXISTS seguridad.auditoria_politica (
  unica           boolean PRIMARY KEY DEFAULT true CHECK (unica),
  meses_retencion integer NOT NULL DEFAULT 120 CHECK (meses_retencion >= 12)
);
INSERT INTO seguridad.auditoria_politica DEFAULT VALUES ON CONFLICT DO NOTHING;
COMMENT ON TABLE seguridad.auditoria_politica IS 'Meses que se conserva la auditoría antes de poder depurarla.';

-- ── Escritura ────────────────────────────────────────────────────────────────────────────

-- Quita vacíos, secretos y columnas omitidas, y recorta textos enormes.
CREATE OR REPLACE FUNCTION seguridad.fn_auditoria_limpiar(p_fila jsonb, p_omitir text[])
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $fn$
  SELECT COALESCE(jsonb_object_agg(campo, CASE
           WHEN campo = ANY (p_omitir) THEN to_jsonb('(no se guarda)'::text)
           WHEN length(valor::text) > 4000 THEN to_jsonb(format('(%s caracteres)', length(valor::text)))
           ELSE valor END), '{}'::jsonb)
    FROM jsonb_each(p_fila) AS e(campo, valor)
   WHERE campo !~* '(hash|password|token|secret)'
$fn$;

CREATE OR REPLACE FUNCTION seguridad.fn_auditoria_agregar(
  p_accion text, p_tabla text, p_registro text, p_antes jsonb, p_despues jsonb, p_detalle jsonb,
  p_id_usuario bigint DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_texto text := current_setting('cpa.contexto', true);
  c jsonb := CASE WHEN v_texto IS JSON OBJECT THEN v_texto::jsonb ELSE '{}'::jsonb END;
BEGIN
  INSERT INTO seguridad.auditoria (origen, id_usuario, usuario, id_sesion, ip, dispositivo, solicitud, operacion,
                                   accion, tabla, registro, antes, despues, detalle)
  VALUES (
    CASE WHEN c = '{}'::jsonb THEN 'BASE' ELSE 'API' END,
    COALESCE(p_id_usuario, (c->>'idUsuario')::bigint),
    CASE WHEN c = '{}'::jsonb THEN session_user::text ELSE c->>'usuario' END,
    (c->>'idSesion')::bigint, c->>'ip', c->>'dispositivo', c->>'solicitud',
    COALESCE(c->>'operacion', NULLIF(current_setting('application_name', true), '')),
    p_accion, p_tabla, p_registro, NULLIF(p_antes, '{}'::jsonb), NULLIF(p_despues, '{}'::jsonb), p_detalle
  );
END $fn$;

-- TG_ARGV[0]: columnas de la clave primaria; TG_ARGV[1]: columnas cuyo contenido no se guarda.
CREATE OR REPLACE FUNCTION seguridad.fn_auditar_fila()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_antes jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  v_despues jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  v_fila jsonb := COALESCE(v_despues, v_antes);
  v_omitir text[] := string_to_array(TG_ARGV[1], ',');
  v_registro text;
  v_clave boolean := false;
BEGIN
  SELECT string_agg(v_fila->>columna, '/' ORDER BY orden) INTO v_registro
    FROM unnest(string_to_array(TG_ARGV[0], ',')) WITH ORDINALITY AS k(columna, orden);

  IF TG_OP = 'UPDATE' THEN
    v_clave := v_antes->'contrasena_hash' IS DISTINCT FROM v_despues->'contrasena_hash'
               -- La misma clave guardada con un algoritmo mejor no es un cambio de clave.
               AND COALESCE(current_setting('cpa.conservar_sesion', true), '') <> 'todas';
    SELECT jsonb_object_agg(d.key, v_antes->d.key), jsonb_object_agg(d.key, d.value) INTO v_antes, v_despues
      FROM jsonb_each(v_despues) d
     WHERE d.value IS DISTINCT FROM v_antes->d.key
       AND d.key NOT IN ('fecha_modificacion', 'version_registro', 'id_usuario_modificacion',
                         'user_id_modificacion', 'updated_at');
  ELSE
    v_antes := jsonb_strip_nulls(v_antes);
    v_despues := jsonb_strip_nulls(v_despues);
  END IF;

  v_antes := COALESCE(seguridad.fn_auditoria_limpiar(v_antes, v_omitir), '{}'::jsonb);
  v_despues := COALESCE(seguridad.fn_auditoria_limpiar(v_despues, v_omitir), '{}'::jsonb);
  IF v_clave THEN v_despues := v_despues || '{"clave_cambiada": true}'::jsonb; END IF;
  IF TG_OP = 'UPDATE' AND v_despues = '{}'::jsonb THEN RETURN NULL; END IF;

  PERFORM seguridad.fn_auditoria_agregar(
    CASE TG_OP WHEN 'INSERT' THEN 'CREAR' WHEN 'UPDATE' THEN 'MODIFICAR' ELSE 'ELIMINAR' END,
    TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, v_registro, v_antes, v_despues, NULL);
  RETURN NULL;
END $fn$;

-- Ingresos y salidas: la fila de sesión guarda huellas de tokens, así que no se copia.
CREATE OR REPLACE FUNCTION seguridad.fn_auditar_sesion()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM seguridad.fn_auditoria_agregar('INGRESO', 'seguridad.sesion', NEW.id_sesion::text, NULL, NULL,
      jsonb_build_object('id_persona', NEW.id_persona), NEW.id_persona);
  ELSIF OLD.esta_activa AND NOT NEW.esta_activa THEN
    PERFORM seguridad.fn_auditoria_agregar('SALIDA', 'seguridad.sesion', NEW.id_sesion::text, NULL, NULL,
      jsonb_build_object('id_persona', NEW.id_persona, 'motivo', NEW.tipo_logout));
  END IF;
  RETURN NULL;
END $fn$;

CREATE OR REPLACE TRIGGER zz_auditoria AFTER INSERT OR UPDATE ON seguridad.sesion
  FOR EACH ROW EXECUTE FUNCTION seguridad.fn_auditar_sesion();

-- Vaciar una tabla no dispara los triggers por fila: queda anotado el hecho.
CREATE OR REPLACE FUNCTION seguridad.fn_auditar_vaciado()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  PERFORM seguridad.fn_auditoria_agregar('VACIAR', TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, NULL, NULL, NULL, NULL);
  RETURN NULL;
END $fn$;

-- ── Solo se agrega ───────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION seguridad.fn_auditoria_inmutable()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  -- Aunque alguien active la depuración a mano, lo reciente no se puede borrar.
  IF TG_OP = 'DELETE' AND current_setting('cpa.depurar_auditoria', true) = 'si' THEN
    IF OLD.fecha < now() - make_interval(months => (SELECT meses_retencion FROM seguridad.auditoria_politica)) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'La auditoría no se edita ni se borra.';
END $fn$;

DROP TRIGGER IF EXISTS trg_auditoria_inmutable ON seguridad.auditoria;
CREATE TRIGGER trg_auditoria_inmutable BEFORE UPDATE OR DELETE ON seguridad.auditoria
  FOR EACH ROW EXECUTE FUNCTION seguridad.fn_auditoria_inmutable();
DROP TRIGGER IF EXISTS trg_auditoria_sin_vaciar ON seguridad.auditoria;
CREATE TRIGGER trg_auditoria_sin_vaciar BEFORE TRUNCATE ON seguridad.auditoria
  FOR EACH STATEMENT EXECUTE FUNCTION seguridad.fn_auditoria_inmutable();

-- Tarea manual de mantenimiento, después de respaldar: docs/runbooks/auditoria.md.
CREATE OR REPLACE FUNCTION seguridad.fn_auditoria_depurar(p_anteriores_a timestamptz)
RETURNS bigint LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_meses integer := (SELECT meses_retencion FROM seguridad.auditoria_politica);
  v_filas bigint;
BEGIN
  IF p_anteriores_a IS NULL OR p_anteriores_a > now() - make_interval(months => v_meses) THEN
    RAISE EXCEPTION USING ERRCODE = '22023',
      MESSAGE = format('Solo se puede depurar lo que tiene más de %s meses.', v_meses);
  END IF;
  PERFORM set_config('cpa.depurar_auditoria', 'si', true);
  DELETE FROM seguridad.auditoria WHERE fecha < p_anteriores_a;
  GET DIAGNOSTICS v_filas = ROW_COUNT;
  PERFORM set_config('cpa.depurar_auditoria', '', true);
  PERFORM seguridad.fn_auditoria_agregar('DEPURAR', 'seguridad.auditoria', NULL, NULL, NULL,
    jsonb_build_object('anteriores_a', p_anteriores_a, 'filas', v_filas));
  RETURN v_filas;
END $fn$;

-- ── Tablas auditadas ─────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION seguridad.fn_auditar_tabla(p_tabla regclass, p_omitir text[] DEFAULT '{}')
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_clave text;
BEGIN
  SELECT string_agg(a.attname, ',' ORDER BY array_position(i.indkey::int2[], a.attnum)) INTO v_clave
    FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey::int2[])
   WHERE i.indrelid = p_tabla AND i.indisprimary;
  -- REPLACE y no DROP: no detiene a quien solo está leyendo.
  EXECUTE format('CREATE OR REPLACE TRIGGER zz_auditoria_vaciar AFTER TRUNCATE ON %s FOR EACH STATEMENT '
    || 'EXECUTE FUNCTION seguridad.fn_auditar_vaciado()', p_tabla);
  EXECUTE format('CREATE OR REPLACE TRIGGER zz_auditoria AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW '
    || 'EXECUTE FUNCTION seguridad.fn_auditar_fila(%L, %L)', p_tabla, COALESCE(v_clave, ''),
    array_to_string(p_omitir, ','));
END $fn$;

DO $do$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT format('%I.%I', schemaname, tablename)::regclass AS tabla, tablename
      FROM pg_tables
     WHERE schemaname IN ('administracion', 'contabilidad', 'deuda', 'infraestructura', 'inventario', 'persona',
                          'seguridad', 'servicios_educativos', 'societario')
       -- Infraestructura técnica, la propia auditoría y lo que solo contiene secretos.
       AND format('%s.%s', schemaname, tablename) NOT IN (
         'infraestructura.schema_migrations', 'infraestructura.operacion_idempotente', 'seguridad.auditoria',
         'seguridad.action_log', 'seguridad.sesion', 'seguridad.usuario_token_accion')
     ORDER BY 1
  LOOP
    -- Un borrador puede contener cualquier cosa escrita a medias: se anota que cambió, no qué.
    PERFORM seguridad.fn_auditar_tabla(t.tabla, CASE WHEN t.tablename = 'registro_borrador'
      THEN ARRAY['payload_json', 'ids_json', 'metadata_json'] ELSE '{}'::text[] END);
  END LOOP;
END $do$;

REVOKE ALL ON seguridad.auditoria, seguridad.auditoria_politica FROM PUBLIC;
REVOKE ALL ON FUNCTION seguridad.fn_auditoria_agregar(text, text, text, jsonb, jsonb, jsonb, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION seguridad.fn_auditoria_depurar(timestamptz), seguridad.fn_auditar_tabla(regclass, text[])
  FROM PUBLIC;
