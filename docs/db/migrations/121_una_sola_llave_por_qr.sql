-- 121_una_sola_llave_por_qr.sql
-- Propósito:
--   Un pago por QR se identifica igual al cobrar que al buscarlo en el banco: mayúsculas, solo letras y números, y sin
--   ceros a la izquierda. Con dos maneras, el mismo comprobante copiado con ceros parecía otro pago.
--
-- Datos: vuelve a escribir las llaves guardadas. Lo que cada documento muestra no cambia. Si dos llaves resultan ser el
--   mismo pago, se detiene y dice en qué documentos están: hay que decidir cuál es el bueno. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.pago_qr', 'contabilidad.pago_qr_parte'], 'ACCESS EXCLUSIVE');

DO $do$
DECLARE
  v_repetidos text;
BEGIN
  SELECT string_agg(format('%s en %s', x.llaves, x.documentos), '; ') INTO v_repetidos
    FROM (SELECT string_agg(DISTINCT q.referencia::text, ' y ') AS llaves, string_agg(DISTINCT p.documento::text, ', ') AS documentos
            FROM contabilidad.pago_qr q LEFT JOIN contabilidad.pago_qr_parte p USING (referencia)
            CROSS JOIN LATERAL (SELECT regexp_replace(regexp_replace(upper(q.referencia), '[^A-Z0-9]', '', 'g'), '^0+', '') AS llave) k
           WHERE k.llave <> '' GROUP BY k.llave HAVING COUNT(DISTINCT q.referencia) > 1) x;
  IF v_repetidos IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23505',
      MESSAGE = 'El mismo pago por QR está registrado con más de un número: ' || v_repetidos,
      HINT = 'Observa o anula los documentos que no corresponden y vuelve a migrar.';
  END IF;
END $do$;

ALTER TABLE contabilidad.pago_qr_parte DROP CONSTRAINT IF EXISTS pago_qr_parte_referencia_fkey;
ALTER TABLE contabilidad.pago_qr_parte
  ADD CONSTRAINT pago_qr_parte_referencia_fkey FOREIGN KEY (referencia) REFERENCES contabilidad.pago_qr (referencia) ON UPDATE CASCADE;

UPDATE contabilidad.pago_qr q SET referencia = k.llave
  FROM (SELECT referencia, regexp_replace(regexp_replace(upper(referencia), '[^A-Z0-9]', '', 'g'), '^0+', '') AS llave FROM contabilidad.pago_qr) k
 WHERE k.referencia = q.referencia AND k.llave <> '' AND k.llave <> q.referencia;
SET CONSTRAINTS ALL IMMEDIATE;

COMMENT ON TABLE contabilidad.pago_qr IS
  'Un pago por QR y cuánto fue. La referencia se guarda en mayúsculas, sin separadores ni ceros a la izquierda. Sin documentos vigentes, desaparece.';
