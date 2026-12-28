-- 132_llaves_del_navegador.sql
-- Propósito: entrar con la huella o el rostro también desde el navegador del celular.
--
--   * `equipo_llave`: lo que un equipo de confianza (migración 110) agrega cuando su credencial es una llave
--     del navegador. Solo la parte pública: la privada no sale del celular. El plazo, el máximo de equipos, y
--     revocar al cambiar la clave o quedar inactivo son los de `equipo_confianza`, sin repetirlos aquí.
--   * `reto_llave`: el número al azar que el celular firma. Dura minutos, sirve una vez y solo para lo que se
--     pidió. Vive en la base porque atienden varias API a la vez. Se guarda su huella (sha256).
--
-- Convive con la versión anterior de la API: las tablas son nuevas, y esa versión lista y quita estos equipos
-- como a cualquier otro. Su credencial no la acepta el ingreso de la app.
-- Datos: no modifica filas. Idempotente.

-- En el orden en que las toca un cambio de clave.
SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['seguridad.sesion', 'seguridad.equipo_confianza'], 'SHARE ROW EXCLUSIVE');

CREATE TABLE IF NOT EXISTS seguridad.equipo_llave (
  id_equipo     bigint PRIMARY KEY REFERENCES seguridad.equipo_confianza (id_equipo) ON DELETE CASCADE,
  id_credencial text NOT NULL UNIQUE CHECK (length(id_credencial) BETWEEN 1 AND 1400),
  clave_publica bytea NOT NULL,
  contador      bigint NOT NULL DEFAULT 0 CHECK (contador >= 0),
  sincronizable boolean NOT NULL DEFAULT false
);
COMMENT ON TABLE seguridad.equipo_llave IS
  'Llave con la que un navegador vuelve a entrar. Solo la parte pública: con esta tabla no se puede entrar.';
COMMENT ON COLUMN seguridad.equipo_llave.contador IS 'Usos que dice llevar el equipo; 0 si no los cuenta. Nunca retrocede.';
COMMENT ON COLUMN seguridad.equipo_llave.sincronizable IS 'El sistema del celular puede copiarla a otros equipos de la misma persona.';
SELECT seguridad.fn_auditar_tabla('seguridad.equipo_llave', ARRAY['id_credencial', 'clave_publica', 'contador']);

CREATE TABLE IF NOT EXISTS seguridad.reto_llave (
  reto_hash text PRIMARY KEY,
  proposito varchar(10) NOT NULL CHECK (proposito IN ('ACTIVAR', 'ENTRAR')),
  id_sesion bigint REFERENCES seguridad.sesion (id_sesion) ON DELETE CASCADE,
  vence     timestamptz NOT NULL,
  CONSTRAINT ck_reto_llave_sesion CHECK ((proposito = 'ACTIVAR') = (id_sesion IS NOT NULL))
);
COMMENT ON TABLE seguridad.reto_llave IS 'Retos pendientes. Se borran al usarse, y los vencidos al pedir otro.';
COMMENT ON COLUMN seguridad.reto_llave.id_sesion IS 'Para activar, la sesión que lo pidió. Para entrar todavía no se sabe quién es.';
CREATE INDEX IF NOT EXISTS ix_reto_llave_vence ON seguridad.reto_llave (vence);
CREATE INDEX IF NOT EXISTS ix_reto_llave_sesion ON seguridad.reto_llave (id_sesion) WHERE id_sesion IS NOT NULL;

REVOKE ALL ON seguridad.equipo_llave, seguridad.reto_llave FROM PUBLIC;
