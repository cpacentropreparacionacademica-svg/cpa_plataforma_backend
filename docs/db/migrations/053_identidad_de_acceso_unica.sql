-- 053_identidad_de_acceso_unica.sql
-- Propósito:
--   Se entra con el nombre de usuario o con el correo. Si dos cuentas comparten uno de esos
--   datos, el ingreso encuentra a la persona equivocada y la otra se queda fuera. Desde aquí,
--   lo que identifica a una cuenta no puede repetirse en otra, venga de donde venga el cambio.
--
-- Alcance: solo personas con usuario. Un padre y su hijo pueden compartir correo de contacto.
-- Datos: no modifica filas. Los repetidos que ya existan se avisan y siguen como están; la
-- regla se aplica cuando alguien crea una cuenta o cambia su correo o su usuario. Idempotente.

CREATE OR REPLACE FUNCTION persona.fn_identidad_de_acceso_unica()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_correo text;
  v_usuario text;
BEGIN
  IF TG_TABLE_NAME = 'persona' THEN
    IF NOT EXISTS (SELECT 1 FROM persona.persona_usuario u WHERE u.id_persona = NEW.id_persona) THEN RETURN NEW; END IF;
    v_correo := lower(btrim(NEW.email));
  ELSE
    v_usuario := lower(btrim(NEW.nombre_usuario));
    IF TG_OP = 'INSERT' THEN
      SELECT lower(btrim(p.email)) INTO v_correo FROM persona.persona p WHERE p.id_persona = NEW.id_persona;
    END IF;
  END IF;

  -- Dos altas simultáneas con el mismo dato esperan una a la otra. En orden, para no cruzarse.
  PERFORM pg_advisory_xact_lock(hashtextextended('cpa.identidad:' || dato, 0))
     FROM (SELECT DISTINCT d AS dato FROM unnest(ARRAY[v_correo, v_usuario]) d WHERE d <> '' ORDER BY 1) t;

  IF v_correo <> '' AND EXISTS (
    SELECT 1 FROM persona.persona_usuario u JOIN persona.persona p ON p.id_persona = u.id_persona
     WHERE u.id_persona <> NEW.id_persona AND (lower(btrim(p.email)) = v_correo OR lower(u.nombre_usuario) = v_correo)) THEN
    RAISE EXCEPTION USING ERRCODE = '23505', DETAIL = 'Key (email)=() already exists.',
      MESSAGE = 'Otra cuenta ya usa ese correo para entrar. Usa un correo distinto para esta persona.';
  END IF;
  -- El usuario repetido contra otro usuario ya lo impide su índice único.
  IF v_usuario <> '' AND EXISTS (
    SELECT 1 FROM persona.persona_usuario u JOIN persona.persona p ON p.id_persona = u.id_persona
     WHERE u.id_persona <> NEW.id_persona AND lower(btrim(p.email)) = v_usuario) THEN
    RAISE EXCEPTION USING ERRCODE = '23505', DETAIL = 'Key (nombre_usuario)=() already exists.',
      MESSAGE = 'Ese nombre de usuario es el correo con el que entra otra cuenta. Elige otro.';
  END IF;
  RETURN NEW;
END $fn$;

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['persona.persona', 'persona.persona_usuario'], 'SHARE ROW EXCLUSIVE');

CREATE OR REPLACE TRIGGER trg_identidad_de_acceso_unica
  BEFORE UPDATE OF email ON persona.persona FOR EACH ROW
  WHEN (lower(btrim(NEW.email)) IS DISTINCT FROM lower(btrim(OLD.email)))
  EXECUTE FUNCTION persona.fn_identidad_de_acceso_unica();
CREATE OR REPLACE TRIGGER trg_identidad_de_acceso_unica_alta
  BEFORE INSERT ON persona.persona_usuario FOR EACH ROW
  EXECUTE FUNCTION persona.fn_identidad_de_acceso_unica();
CREATE OR REPLACE TRIGGER trg_identidad_de_acceso_unica_cambio
  BEFORE UPDATE OF nombre_usuario ON persona.persona_usuario FOR EACH ROW
  WHEN (lower(btrim(NEW.nombre_usuario)) IS DISTINCT FROM lower(btrim(OLD.nombre_usuario)))
  EXECUTE FUNCTION persona.fn_identidad_de_acceso_unica();

DO $do$
DECLARE
  v_cuentas text;
BEGIN
  SELECT string_agg(ids, '; ') INTO v_cuentas FROM (
    SELECT string_agg(id_persona::text, ', ' ORDER BY id_persona) AS ids FROM (
      SELECT u.id_persona, lower(btrim(p.email)) AS dato FROM persona.persona_usuario u JOIN persona.persona p USING (id_persona)
      UNION SELECT u.id_persona, lower(btrim(u.nombre_usuario)) FROM persona.persona_usuario u
    ) d WHERE dato <> '' GROUP BY dato HAVING count(DISTINCT id_persona) > 1) r;
  IF v_cuentas IS NOT NULL THEN
    RAISE WARNING 'Hay cuentas que comparten el correo o el usuario con que se entra. Corrige una de cada grupo de personas: %.', v_cuentas;
  END IF;
END $do$;
