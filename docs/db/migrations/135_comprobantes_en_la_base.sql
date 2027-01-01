-- 135_comprobantes_en_la_base.sql
-- Propósito:
--   Los comprobantes (foto o PDF) se guardan aquí: el servicio de afuera nunca se configuró y así viajan con
--   los respaldos. `contabilidad.archivo.url_archivo` y `archivos_transaccion.link_archivo` guardan su
--   dirección (`/api/contabilidad/adjuntos/<id>`).
--   Van aparte de `inventario.foto` porque esas se ven sin sesión y un comprobante no.
-- Datos: no modifica filas. Idempotente.

CREATE TABLE IF NOT EXISTS contabilidad.adjunto (
  id_adjunto          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tipo                varchar(20) NOT NULL CHECK (tipo IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
  contenido           bytea NOT NULL CHECK (octet_length(contenido) BETWEEN 1 AND 5242880),
  id_usuario_creador  bigint,
  fecha_registro      timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE contabilidad.adjunto IS
  'Contenido de los comprobantes. No se editan: cambiar el comprobante crea otro.';

REVOKE ALL ON contabilidad.adjunto FROM PUBLIC;
