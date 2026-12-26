-- 053_identidad_de_acceso_unica.sql
-- Propósito:
--   Se entra con el nombre de usuario o con el correo. Si dos cuentas comparten uno de esos
--   datos, el ingreso encuentra a la persona equivocada y la otra se queda fuera. Desde aquí,
--   lo que identifica a una cuenta no puede repetirse en otra, venga de donde venga el cambio.
--
-- Alcance: solo personas con usuario. Un padre y su hijo pueden compartir correo de contacto.
-- Datos: no modifica filas. Los repetidos que ya existan se avisan y siguen como están; la
-- regla se aplica cuando alguien crea una cuenta o cambia su correo o su usuario. Idempotente.

-- Cómo se compara: sin mayúsculas, espacios de ningún tipo ni caracteres invisibles, y con la misma
-- letra escrita de una sola forma («é» puede guardarse como uno o como dos caracteres). Las
-- tildes sí distinguen: son direcciones diferentes.
CREATE OR REPLACE FUNCTION persona.fn_dato_de_acceso(p_dato text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog AS $fn$
  SELECT NULLIF(lower(regexp_replace(normalize(p_dato, NFKC), '[\s\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]', '', 'g')), '')
$fn$;

CREATE OR REPLACE FUNCTION persona.fn_identidad_de_acceso_unica()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_correo text;
  v_usuario text;
BEGIN
  IF TG_TABLE_NAME = 'persona' THEN
    IF NOT EXISTS (SELECT 1 FROM persona.persona_usuario u WHERE u.id_persona = NEW.id_persona) THEN RETURN NEW; END IF;
    v_correo := persona.fn_dato_de_acceso(NEW.email);
  ELSE
    v_usuario := persona.fn_dato_de_acceso(NEW.nombre_usuario);
    IF TG_OP = 'INSERT' THEN
      -- Bloqueada: si alguien está cambiando ese correo ahora mismo, se espera y se lee el definitivo.
      SELECT persona.fn_dato_de_acceso(p.email) INTO v_correo
        FROM persona.persona p WHERE p.id_persona = NEW.id_persona FOR NO KEY UPDATE;
    END IF;
  END IF;

  -- Dos altas simultáneas con el mismo dato esperan una a la otra. En orden, para no cruzarse.
  PERFORM pg_advisory_xact_lock(hashtextextended('cpa.identidad:' || dato, 0))
     FROM (SELECT DISTINCT d AS dato FROM unnest(ARRAY[v_correo, v_usuario]) d WHERE d IS NOT NULL ORDER BY 1) t;

  IF v_correo IS NOT NULL AND EXISTS (
    SELECT 1 FROM persona.persona_usuario u JOIN persona.persona p ON p.id_persona = u.id_persona
     WHERE u.id_persona <> NEW.id_persona AND v_correo IN (persona.fn_dato_de_acceso(p.email), persona.fn_dato_de_acceso(u.nombre_usuario))) THEN
    RAISE EXCEPTION USING ERRCODE = '23505', DETAIL = 'Key (email)=() already exists.',
      MESSAGE = 'Otra cuenta ya usa ese correo para entrar. Usa un correo distinto para esta persona.';
  END IF;
  -- El índice único del usuario solo iguala mayúsculas: un espacio de más lo burlaba.
  IF v_usuario IS NOT NULL AND EXISTS (
    SELECT 1 FROM persona.persona_usuario u JOIN persona.persona p ON p.id_persona = u.id_persona
     WHERE u.id_persona <> NEW.id_persona AND v_usuario IN (persona.fn_dato_de_acceso(p.email), persona.fn_dato_de_acceso(u.nombre_usuario))) THEN
    RAISE EXCEPTION USING ERRCODE = '23505', DETAIL = 'Key (nombre_usuario)=() already exists.',
      MESSAGE = 'Ese nombre ya sirve para entrar a otra cuenta. Elige otro.';
  END IF;
  RETURN NEW;
END $fn$;

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['persona.persona', 'persona.persona_usuario'], 'SHARE ROW EXCLUSIVE');

CREATE OR REPLACE TRIGGER trg_identidad_de_acceso_unica
  BEFORE UPDATE OF email ON persona.persona FOR EACH ROW
  WHEN (persona.fn_dato_de_acceso(NEW.email) IS DISTINCT FROM persona.fn_dato_de_acceso(OLD.email))
  EXECUTE FUNCTION persona.fn_identidad_de_acceso_unica();
CREATE OR REPLACE TRIGGER trg_identidad_de_acceso_unica_alta
  BEFORE INSERT ON persona.persona_usuario FOR EACH ROW
  EXECUTE FUNCTION persona.fn_identidad_de_acceso_unica();
CREATE OR REPLACE TRIGGER trg_identidad_de_acceso_unica_cambio
  BEFORE UPDATE OF nombre_usuario ON persona.persona_usuario FOR EACH ROW
  WHEN (persona.fn_dato_de_acceso(NEW.nombre_usuario) IS DISTINCT FROM persona.fn_dato_de_acceso(OLD.nombre_usuario))
  EXECUTE FUNCTION persona.fn_identidad_de_acceso_unica();

DO $do$
DECLARE
  v_cuentas text;
BEGIN
  SELECT string_agg(ids, '; ') INTO v_cuentas FROM (
    SELECT string_agg(id_persona::text, ', ' ORDER BY id_persona) AS ids FROM (
      SELECT u.id_persona, persona.fn_dato_de_acceso(p.email) AS dato FROM persona.persona_usuario u JOIN persona.persona p USING (id_persona)
      UNION SELECT u.id_persona, persona.fn_dato_de_acceso(u.nombre_usuario) FROM persona.persona_usuario u
    ) d WHERE dato IS NOT NULL GROUP BY dato HAVING count(DISTINCT id_persona) > 1) r;
  IF v_cuentas IS NOT NULL THEN
    RAISE WARNING 'Hay cuentas que comparten el correo o el usuario con que se entra. Corrige una de cada grupo de personas: %.', v_cuentas;
  END IF;
END $do$;
