-- 134_fotos_de_productos.sql
-- Propósito:
--   Las fotos de los productos se guardan aquí y no en un servicio de afuera: nunca llegó a configurarse uno,
--   y así la foto viaja con los respaldos de la base. `inventario.bien.imagen_url` guarda su dirección
--   (`/api/inventario/fotos/<id>`), como antes guardaba la del servicio externo.
--   La web la achica antes de enviarla; el tope evita que una foto entera de la cámara llene la base.
-- Datos: no modifica filas. Idempotente.

CREATE TABLE IF NOT EXISTS inventario.foto (
  id_foto             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tipo                varchar(20) NOT NULL CHECK (tipo IN ('image/jpeg', 'image/png', 'image/webp')),
  contenido           bytea NOT NULL CHECK (octet_length(contenido) BETWEEN 1 AND 524288),
  id_usuario_creador  bigint,
  fecha_registro      timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE inventario.foto IS
  'Fotos de productos. No se editan: cambiar la foto crea otra, y por eso el navegador puede guardarlas.';

REVOKE ALL ON inventario.foto FROM PUBLIC;
