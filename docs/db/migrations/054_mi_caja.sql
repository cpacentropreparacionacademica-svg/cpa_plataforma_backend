-- 054_mi_caja.sql
-- Propósito:
--   Cada cajero ve solo sus ventas y los cobros de su caja. Quién vendió ya se guarda en
--   `contabilidad.transaccion.id_usuario_creador`; falta poder buscarlo sin leer todo el libro.
--
-- Datos: no modifica filas. Una venta antigua sin autor sigue sin autor y no aparece en ninguna
-- caja: la ven quienes consultan la contabilidad. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.transaccion'], 'SHARE ROW EXCLUSIVE');

CREATE INDEX IF NOT EXISTS ix_transaccion_autor ON contabilidad.transaccion (id_usuario_creador, fecha_transaccion);
