-- 129_el_qr_que_queda_a_favor.sql
-- Propósito:
--   * Un cobro que nace de lo pagado por QR en un documento anulado dice de cuál viene. Es solo ese QR: no entra efectivo.
--   * La base escribe siempre igual la llave de un pago por QR (121), venga de la versión del servidor que venga. Si el
--     pago ya está con otra forma de escribirlo, no se guarda dos veces.
--
-- Datos: solo vuelve a escribir las llaves que hicieran falta. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.cobro_caja', 'contabilidad.pago_qr', 'contabilidad.pago_qr_parte'],
  'ACCESS EXCLUSIVE');

ALTER TABLE contabilidad.cobro_caja
  ADD COLUMN IF NOT EXISTS viene_de varchar(20),
  DROP CONSTRAINT IF EXISTS ck_cobro_solo_qr;
ALTER TABLE contabilidad.cobro_caja ADD CONSTRAINT ck_cobro_solo_qr CHECK (viene_de IS NULL OR (efectivo = 0 AND id_tienda IS NULL));
COMMENT ON COLUMN contabilidad.cobro_caja.viene_de IS
  'Documento anulado cuyo pago por QR quedó aquí a favor. No es de ninguna caja: si falta efectivo, se cobra aparte.';

CREATE OR REPLACE FUNCTION contabilidad.fn_una_sola_llave_de_qr()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  NEW.referencia := COALESCE(NULLIF(regexp_replace(regexp_replace(upper(NEW.referencia), '[^A-Z0-9]', '', 'g'), '^0+', ''), ''), NEW.referencia);
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_una_sola_llave BEFORE INSERT OR UPDATE OF referencia ON contabilidad.pago_qr
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_una_sola_llave_de_qr();
CREATE OR REPLACE TRIGGER trg_una_sola_llave BEFORE INSERT OR UPDATE OF referencia ON contabilidad.pago_qr_parte
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_una_sola_llave_de_qr();

-- Lo que la versión anterior hubiera escrito con ceros entre la 121 y esta. Si choca con otro, se detiene.
UPDATE contabilidad.pago_qr SET referencia = referencia WHERE referencia ~ '^0|[^A-Z0-9]';
