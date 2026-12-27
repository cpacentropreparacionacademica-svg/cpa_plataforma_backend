-- 122_de_donde_sale_lo_que_se_devuelve.sql
-- Propósito:
--   Al devolver o anular efectivo se dice de qué caja sale. Si no salió de ninguna, queda escrito por qué, y no se le
--   anota a nadie.
--
-- Datos: no modifica filas. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.caja_paquete', 'contabilidad.devolucion_saldo'], 'ACCESS EXCLUSIVE');

ALTER TABLE contabilidad.caja_paquete
  ALTER COLUMN id_cajero DROP NOT NULL,
  ALTER COLUMN id_tienda DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS motivo_sin_caja varchar(200),
  DROP CONSTRAINT IF EXISTS ck_caja_paquete_de_quien;
ALTER TABLE contabilidad.caja_paquete ADD CONSTRAINT ck_caja_paquete_de_quien CHECK (
  CASE WHEN motivo_sin_caja IS NULL THEN num_nonnulls(id_cajero, id_tienda) = 2
       ELSE num_nonnulls(id_cajero, id_tienda) = 0 AND length(btrim(motivo_sin_caja)) >= 3 END);
COMMENT ON COLUMN contabilidad.caja_paquete.motivo_sin_caja IS 'Por qué ese dinero no entró ni salió de la caja de nadie.';

ALTER TABLE contabilidad.devolucion_saldo ADD COLUMN IF NOT EXISTS motivo_sin_caja varchar(200);
COMMENT ON COLUMN contabilidad.devolucion_saldo.motivo_sin_caja IS
  'Por qué el efectivo no salió de una caja. Si salió de una, está en `caja_salida`; las anteriores a la 122 no lo dicen.';
