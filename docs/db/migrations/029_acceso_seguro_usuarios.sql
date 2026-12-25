-- 029_acceso_seguro_usuarios.sql
--
-- Tres garantías sobre las cuentas de acceso, impuestas en la base para que valgan
-- también cuando la cuenta se toca con un script o con SQL directo:
--
--   1) Marca de cambio de clave obligatorio, para las claves temporales.
--   2) Cambiar la clave o desactivar a un usuario cierra sus sesiones.
--   3) Ninguna cuenta queda utilizable con las claves iniciales de las migraciones
--      003, 009, 010 y 023 ni con la de la cuenta de prueba del volcado docs/db/ddl.sql:
--      todas están publicadas en el repositorio.
--
-- Efecto sobre un entorno vivo: ninguno si la clave ya se rotó. El punto 3 compara el
-- hash EXACTO de la clave inicial; una clave propia no coincide y no se toca.
-- Una instalación nueva nace con las cuentas base bloqueadas y se habilita con
-- BOOTSTRAP_ADMIN_USERNAME / BOOTSTRAP_ADMIN_PASSWORD (scripts/bootstrap-admin.js).
--
-- Idempotente.

-- La sesión se busca por este valor en cada petición.
-- Va antes que el ALTER a propósito: un ingreso toma primero `sesion` y después
-- `persona_usuario`. Con el orden inverso, migrar con la API en marcha y alguien
-- entrando terminaba en interbloqueo.
CREATE INDEX IF NOT EXISTS ix_sesion_token_hash
  ON seguridad.sesion ((metadata->>'sessionTokenHash'))
  WHERE esta_activa;

ALTER TABLE persona.persona_usuario
  ADD COLUMN IF NOT EXISTS debe_cambiar_contrasena boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN persona.persona_usuario.debe_cambiar_contrasena IS
  'La clave actual es temporal: la API solo permite cambiarla o cerrar sesión.';

-- `cpa.conservar_sesion` es local a la transacción y admite dos valores:
--   'todas'       el hash se reescribe pero la clave es la misma (mejora de algoritmo);
--   <id_sesion>   el propio usuario cambia su clave: solo sobrevive esa sesión.
CREATE OR REPLACE FUNCTION seguridad.fn_cerrar_sesiones_por_credencial()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_conservar text := COALESCE(current_setting('cpa.conservar_sesion', true), '');
  v_activo boolean := LOWER(COALESCE(NEW.estado_registro, 'activo')) = 'activo';
BEGIN
  IF v_activo AND NEW.contrasena_hash IS NOT DISTINCT FROM OLD.contrasena_hash THEN
    RETURN NULL;
  END IF;
  IF v_activo AND v_conservar = 'todas' THEN
    RETURN NULL;
  END IF;

  UPDATE seguridad.sesion
     SET esta_activa = false,
         timestamp_logout = GREATEST(clock_timestamp(), timestamp_login),
         tipo_logout = CASE WHEN v_activo THEN 'CAMBIO_CLAVE' ELSE 'USUARIO_INACTIVO' END
   WHERE id_persona = NEW.id_persona
     AND esta_activa
     AND (NOT v_activo OR id_sesion::text <> v_conservar);

  UPDATE seguridad.usuario_token_accion
     SET fecha_revocado = now(), estado_registro = 'Revocado'
   WHERE id_persona = NEW.id_persona
     AND fecha_usado IS NULL
     AND fecha_revocado IS NULL;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_cerrar_sesiones_por_credencial ON persona.persona_usuario;
CREATE TRIGGER trg_cerrar_sesiones_por_credencial
  AFTER UPDATE OF contrasena_hash, estado_registro ON persona.persona_usuario
  FOR EACH ROW EXECUTE FUNCTION seguridad.fn_cerrar_sesiones_por_credencial();

-- Sesiones que quedaron abiertas de usuarios ya desactivados.
UPDATE seguridad.sesion s
   SET esta_activa = false,
       timestamp_logout = GREATEST(clock_timestamp(), s.timestamp_login),
       tipo_logout = 'USUARIO_INACTIVO'
  FROM persona.persona_usuario u
 WHERE u.id_persona = s.id_persona
   AND s.esta_activa
   AND LOWER(COALESCE(u.estado_registro, 'activo')) <> 'activo';

-- El valor no tiene formato de hash: ninguna clave puede verificarse contra él.
UPDATE persona.persona_usuario
   SET contrasena_hash = 'bloqueada:clave-inicial',
       debe_cambiar_contrasena = true
 WHERE LOWER(contrasena_hash) IN (
   '89e5c3c5101fe178aace4586f09da37648ac3b21bd57135ca3e99b6ace9cfd63',
   'a531e5f8d7ae8b3b6649c76d729621e879d4eb4c3b4b57b0a4f61b35bdba4b6e',
   '6e97d5a01ae1afc34261511da5d51b7a94016be1f70d547680fee6f3ff48edc6',
   'e720b546415d9adc8dc7d64ad81b77a772d293d512aaa961a7d1c7f0f1908c0d'
 );
