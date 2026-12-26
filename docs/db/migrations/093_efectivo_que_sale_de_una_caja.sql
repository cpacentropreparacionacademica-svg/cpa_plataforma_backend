-- 093_efectivo_que_sale_de_una_caja.sql
-- Propósito:
--   Si una compra, un pago a proveedor o una cuota se paga con efectivo de una caja de tienda, ese
--   dinero sale de lo que el cajero debe contar al cerrar. Anularlo lo devuelve.
--
-- Reglas:
--   * Solo entra en una caja lo que se dice que salió de ella: otro efectivo no toca su cierre.
--   * Toma el turno de la caja, como una venta: el cierre en curso lo espera o queda como posterior.
--   * `SALIDA` y `DEVOLUCION` son tipos aparte: no cuentan como ventas ni anulaciones del cajero.
--
-- La vista `v_movimiento_caja` conserva sus columnas, tenga o no las que agrega la 071. Su
-- definición anterior queda en `v_movimiento_caja_cobros`. Si otra migración la vuelve a definir,
-- quien migra la completa otra vez (`fn_completar_movimiento_caja`).
--
-- Datos: no modifica filas. Repetible.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['persona.persona', 'contabilidad.transaccion', 'infraestructura.tienda',
  'contabilidad.cierre_caja', 'contabilidad.cierre_caja_movimiento'], 'ACCESS EXCLUSIVE');

CREATE TABLE IF NOT EXISTS contabilidad.caja_salida (
  id_transaccion bigint PRIMARY KEY REFERENCES contabilidad.transaccion (id_transaccion),
  id_cajero      bigint NOT NULL REFERENCES persona.persona (id_persona),
  id_tienda      bigint NOT NULL REFERENCES infraestructura.tienda (id_tienda),
  importe        numeric(14,2) NOT NULL CHECK (importe > 0)
);
COMMENT ON TABLE contabilidad.caja_salida IS 'Efectivo de una caja de tienda con el que se pagó una compra, un proveedor o una cuota.';
CREATE INDEX IF NOT EXISTS ix_caja_salida_caja ON contabilidad.caja_salida (id_cajero, id_tienda);
CREATE OR REPLACE TRIGGER trg_historial_inmutable BEFORE UPDATE OR DELETE ON contabilidad.caja_salida
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_documento_solo_se_anula();
CREATE OR REPLACE TRIGGER trg_impedir_vaciado BEFORE TRUNCATE ON contabilidad.caja_salida
  FOR EACH STATEMENT EXECUTE FUNCTION contabilidad.fn_impedir_vaciado();
SELECT seguridad.fn_auditar_tabla('contabilidad.caja_salida');

CREATE OR REPLACE FUNCTION contabilidad.fn_caja_turno_de_salida()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_anulacion constant boolean := TG_TABLE_NAME = 'transaccion';
  v record;
BEGIN
  SELECT s.id_cajero, s.id_tienda, t.fecha_transaccion AS fecha INTO v
    FROM contabilidad.caja_salida s JOIN contabilidad.transaccion t USING (id_transaccion)
   WHERE s.id_transaccion = CASE WHEN v_anulacion THEN (to_jsonb(NEW)->>'id_transaccion_revertida')::bigint ELSE NEW.id_transaccion END;
  IF FOUND THEN
    PERFORM contabilidad.fn_caja_turno(v.id_cajero, v.id_tienda,
      CASE WHEN v_anulacion THEN (to_jsonb(NEW)->>'fecha_transaccion')::date ELSE v.fecha END, false);
  END IF;
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_caja_turno_salida AFTER INSERT ON contabilidad.caja_salida
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_caja_turno_de_salida();
CREATE OR REPLACE TRIGGER trg_caja_turno_devolucion AFTER INSERT ON contabilidad.transaccion
  FOR EACH ROW WHEN (NEW.id_transaccion_revertida IS NOT NULL) EXECUTE FUNCTION contabilidad.fn_caja_turno_de_salida();

ALTER TABLE contabilidad.cierre_caja_movimiento DROP CONSTRAINT IF EXISTS cierre_caja_movimiento_tipo_check;
ALTER TABLE contabilidad.cierre_caja_movimiento ADD CONSTRAINT cierre_caja_movimiento_tipo_check
  CHECK (tipo IN ('COBRO', 'ANULACION', 'SALIDA', 'DEVOLUCION'));

-- La 071 define la misma vista. Llegue antes o después, `scripts/migrate-prod.js` llama a esta función
-- al aplicar cada migración, dentro de su transacción: no hay ningún paso a mano.
CREATE OR REPLACE FUNCTION contabilidad.fn_completar_movimiento_caja()
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_columnas text;
  v_salidas text;
  v_previa text := pg_get_viewdef('contabilidad.v_movimiento_caja'::regclass);
BEGIN
  IF v_previa ~ 'caja_salida' THEN RETURN; END IF;
  EXECUTE 'CREATE OR REPLACE VIEW contabilidad.v_movimiento_caja_cobros AS ' || v_previa;
  -- Lo que esta vista no conoce (por ejemplo, el paquete de un cobro) va vacío.
  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum),
         string_agg(CASE WHEN a.attname = ANY (ARRAY['id', 'tipo', 'id_venta', 'fecha', 'fecha_registro', 'glosa', 'efectivo',
                                                     'qr', 'moneda', 'cajero', 'id_tienda', 'id_cierre', 'posterior'])
                         THEN 's.' || quote_ident(a.attname) || '::' || format_type(a.atttypid, a.atttypmod)
                         ELSE 'NULL::' || format_type(a.atttypid, a.atttypmod) END, ', ' ORDER BY a.attnum)
    INTO v_columnas, v_salidas
    FROM pg_attribute a WHERE a.attrelid = 'contabilidad.v_movimiento_caja'::regclass AND a.attnum > 0 AND NOT a.attisdropped;
  EXECUTE format($v$
    CREATE OR REPLACE VIEW contabilidad.v_movimiento_caja AS
    SELECT %s FROM contabilidad.v_movimiento_caja_cobros
    UNION ALL
    SELECT %s FROM (
      SELECT m.*, c.id_cierre,
             (c.id_cierre IS NOT NULL AND NOT EXISTS (
               SELECT 1 FROM contabilidad.cierre_caja_movimiento d
                WHERE d.id_cierre = c.id_cierre AND d.id_transaccion = m.id)) AS posterior
        FROM (
          SELECT t.id_transaccion AS id, 'SALIDA'::text AS tipo, NULL::bigint AS id_venta, t.fecha_transaccion AS fecha,
                 t.fecha_registro, t.glosa, -q.importe AS efectivo, 0::numeric AS qr, 'BOB'::text AS moneda, q.id_cajero AS cajero, q.id_tienda
            FROM contabilidad.caja_salida q JOIN contabilidad.transaccion t USING (id_transaccion)
          UNION ALL
          SELECT r.id_transaccion, 'DEVOLUCION', NULL, r.fecha_transaccion,
                 r.fecha_registro, r.glosa, q.importe, 0, 'BOB', q.id_cajero, q.id_tienda
            FROM contabilidad.caja_salida q
            JOIN contabilidad.transaccion r ON r.id_transaccion_revertida = q.id_transaccion
             AND lower(COALESCE(r.estado_registro, 'activo')) = 'activo') m
        LEFT JOIN contabilidad.cierre_caja c
          ON c.id_cajero = m.cajero AND c.id_tienda = m.id_tienda AND c.fecha = m.fecha AND c.estado <> 'REABIERTO') s
  $v$, v_columnas, v_salidas);
END $fn$;
SELECT contabilidad.fn_completar_movimiento_caja();
COMMENT ON VIEW contabilidad.v_movimiento_caja IS
  'Dinero que entra y sale de la caja de cada cajero. id_cierre: el vigente de ese día; posterior: no se contó en él.';
COMMENT ON VIEW contabilidad.v_movimiento_caja_cobros IS 'La parte de v_movimiento_caja que son cobros y anulaciones. Usa la otra.';
