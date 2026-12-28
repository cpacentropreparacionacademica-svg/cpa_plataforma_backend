-- 127_cierre_de_caja_por_otra_persona.sql
-- Propósito:
--   Cerrar la caja de quien ya no está. La cierra contabilidad o dirección, con un motivo; queda escrito quién fue, y
--   el check lo da una tercera persona.
--
-- Datos: no modifica filas. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.cierre_caja'], 'ACCESS EXCLUSIVE');

ALTER TABLE contabilidad.cierre_caja
  ADD COLUMN IF NOT EXISTS cerrado_por bigint REFERENCES persona.persona (id_persona),
  ADD COLUMN IF NOT EXISTS motivo_cierre_ajeno varchar(500),
  DROP CONSTRAINT IF EXISTS ck_cierre_caja_por_otro;
ALTER TABLE contabilidad.cierre_caja ADD CONSTRAINT ck_cierre_caja_por_otro CHECK (
  CASE WHEN cerrado_por IS NULL THEN motivo_cierre_ajeno IS NULL
       ELSE cerrado_por <> id_cajero AND revisado_por IS DISTINCT FROM cerrado_por AND length(btrim(COALESCE(motivo_cierre_ajeno, ''))) >= 3 END);
COMMENT ON COLUMN contabilidad.cierre_caja.cerrado_por IS 'Quién la cerró, si no fue su cajero.';
COMMENT ON COLUMN contabilidad.cierre_caja.motivo_cierre_ajeno IS 'Por qué no la cerró su cajero.';
