-- 110_equipos_de_confianza.sql
-- Propósito:
--   Volver a entrar desde el teléfono con el rostro, sin escribir la clave cada vez.
--
--   * `equipo_confianza`: un equipo de una persona. De su credencial solo se guardan huellas (sha256):
--     con esta tabla no se puede entrar.
--   * La credencial cambia en cada uso. `actual_hash` son las que valen ahora: es más de una solo si el
--     equipo repitió la misma petición. `anterior_hash` vale hasta `anterior_hasta`, por si la respuesta
--     no llegó. Cualquier otra del mismo equipo ya se había usado, y el equipo se revoca.
--   * `vence` se cuenta desde la clave y el uso no lo alarga.
--   * Cambiar la clave, recibir una temporal o quedar inactivo revoca todos sus equipos, venga de donde
--     venga el cambio.
--
-- Convive con la versión anterior de la API: la tabla es nueva y el trigger no cambia lo que ya se hacía.
-- Datos: no modifica filas. Idempotente.

-- La sesión va antes que la persona, como al ingresar.
SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['seguridad.sesion', 'persona.persona_usuario'], 'SHARE ROW EXCLUSIVE');

CREATE TABLE IF NOT EXISTS seguridad.equipo_confianza (
  id_equipo      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_persona     bigint NOT NULL REFERENCES persona.persona_usuario (id_persona) ON UPDATE CASCADE ON DELETE CASCADE,
  nombre         varchar(80) NOT NULL CHECK (btrim(nombre) <> ''),
  selector_hash  text NOT NULL UNIQUE,
  actual_hash    text[] NOT NULL CHECK (cardinality(actual_hash) BETWEEN 1 AND 5),
  anterior_hash  text,
  anterior_hasta timestamptz,
  equipo_hash    text NOT NULL,
  creado         timestamptz NOT NULL DEFAULT now(),
  ultimo_uso     timestamptz,
  vence          timestamptz NOT NULL,
  revocado       timestamptz,
  motivo         varchar(20) CHECK (motivo = ANY (ARRAY['QUITADO', 'REEMPLAZADO', 'CREDENCIAL_REPETIDA', 'CAMBIO_CLAVE',
    'USUARIO_INACTIVO']::text[])),
  CONSTRAINT ck_equipo_confianza_anterior CHECK (num_nonnulls(anterior_hash, anterior_hasta) IN (0, 2)),
  CONSTRAINT ck_equipo_confianza_revocado CHECK ((revocado IS NULL) = (motivo IS NULL))
);
COMMENT ON TABLE seguridad.equipo_confianza IS
  'Equipos desde los que una persona vuelve a entrar con el rostro. Solo huellas: la credencial vive en el equipo.';
COMMENT ON COLUMN seguridad.equipo_confianza.selector_hash IS 'Reconoce al equipo aunque presente una credencial vieja.';
COMMENT ON COLUMN seguridad.equipo_confianza.equipo_hash IS
  'La misma huella que `sesion.metadata.deviceTokenHash`: así sus avisos siguen siendo los de ese equipo.';
COMMENT ON COLUMN seguridad.equipo_confianza.vence IS 'Días contados desde que se escribió la clave. Usarlo no lo alarga.';
-- Un mismo equipo no aparece dos veces.
CREATE UNIQUE INDEX IF NOT EXISTS ux_equipo_confianza_vigente
  ON seguridad.equipo_confianza (id_persona, equipo_hash) WHERE revocado IS NULL;

-- Una reescritura del hash con la misma clave ('todas', migración 029) no los toca. Quien cambia su propia
-- clave conserva su sesión, pero no sus equipos.
CREATE OR REPLACE FUNCTION seguridad.fn_revocar_equipos_por_credencial()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_activo boolean := lower(COALESCE(NEW.estado_registro, 'activo')) = 'activo';
BEGIN
  IF v_activo AND (NEW.contrasena_hash IS NOT DISTINCT FROM OLD.contrasena_hash
                   OR COALESCE(current_setting('cpa.conservar_sesion', true), '') = 'todas') THEN
    RETURN NULL;
  END IF;
  UPDATE seguridad.equipo_confianza
     SET revocado = clock_timestamp(), motivo = CASE WHEN v_activo THEN 'CAMBIO_CLAVE' ELSE 'USUARIO_INACTIVO' END
   WHERE id_persona = NEW.id_persona AND revocado IS NULL;
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_revocar_equipos_por_credencial
  AFTER UPDATE OF contrasena_hash, estado_registro ON persona.persona_usuario
  FOR EACH ROW EXECUTE FUNCTION seguridad.fn_revocar_equipos_por_credencial();

SELECT seguridad.fn_auditar_tabla('seguridad.equipo_confianza',
  ARRAY['selector_hash', 'actual_hash', 'anterior_hash', 'equipo_hash']);
REVOKE ALL ON seguridad.equipo_confianza FROM PUBLIC;
REVOKE ALL ON FUNCTION seguridad.fn_revocar_equipos_por_credencial() FROM PUBLIC;
