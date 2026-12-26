-- 094_movimientos_sin_asiento.sql
-- Propósito:
--   Lo registrado antes de que las compras, deudas y cuotas tuvieran asiento no se contabiliza
--   solo: se lista para que el contador decida. Y un reporte explica, cuenta por cuenta, por qué
--   el valor del inventario no coincide con el mayor.
--
-- Reglas:
--   * YA_REGISTRADO: estaba en los libros (en la apertura o en un asiento a mano). Solo se anota.
--   * CONTABILIZAR: genera su asiento contra la cuenta que elige el contador.
--   * Una decisión por registro. Se anula, y el registro vuelve a la lista.
--   * Lo documentado (compra, corrección o decisión) ya no se edita por fuera.
--
-- Datos: no modifica filas. Repetible.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['persona.persona', 'contabilidad.cuenta', 'contabilidad.transaccion',
  'inventario.bien_lote', 'inventario.movimiento_detalle', 'deuda.pago'], 'ACCESS EXCLUSIVE');

CREATE TABLE IF NOT EXISTS contabilidad.regularizacion (
  id_regularizacion bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero          varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^RG-[0-9]{4}-[0-9]{4,}$'),
  origen          varchar(12) NOT NULL CHECK (origen IN ('LOTE', 'MOVIMIENTO', 'DEUDA', 'CUOTA')),
  id_origen       bigint NOT NULL,
  decision        varchar(15) NOT NULL CHECK (decision IN ('YA_REGISTRADO', 'CONTABILIZAR')),
  fecha           date NOT NULL,
  importe         numeric(14,2) NOT NULL CHECK (importe > 0),
  id_cuenta       bigint REFERENCES contabilidad.cuenta (id_cuenta),
  nota            varchar(300) NOT NULL CHECK (length(btrim(nota)) >= 3),
  id_transaccion  bigint UNIQUE REFERENCES contabilidad.transaccion (id_transaccion),
  estado          varchar(10) NOT NULL DEFAULT 'VIGENTE' CHECK (estado IN ('VIGENTE', 'ANULADO')),
  id_transaccion_anulacion bigint UNIQUE REFERENCES contabilidad.transaccion (id_transaccion),
  motivo_anulacion text,
  anulado_en      timestamptz,
  anulado_por     bigint REFERENCES persona.persona (id_persona),
  id_usuario_creador bigint REFERENCES persona.persona (id_persona),
  fecha_registro  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_regularizacion_asiento CHECK (
    (decision = 'CONTABILIZAR') = (id_transaccion IS NOT NULL) AND (decision = 'CONTABILIZAR') = (id_cuenta IS NOT NULL))
);
COMMENT ON TABLE contabilidad.regularizacion IS 'Qué decidió el contador sobre un registro anterior que no tenía asiento.';
CREATE UNIQUE INDEX IF NOT EXISTS uq_regularizacion_vigente ON contabilidad.regularizacion (origen, id_origen) WHERE estado = 'VIGENTE';
CREATE OR REPLACE TRIGGER trg_documento_solo_se_anula BEFORE UPDATE OR DELETE ON contabilidad.regularizacion
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_documento_solo_se_anula();
CREATE OR REPLACE TRIGGER trg_impedir_vaciado BEFORE TRUNCATE ON contabilidad.regularizacion
  FOR EACH STATEMENT EXECUTE FUNCTION contabilidad.fn_impedir_vaciado();
SELECT seguridad.fn_auditar_tabla('contabilidad.regularizacion');

-- ── Cuánto vale cada entrada y salida, y qué asiento la respalda ─────────────────────────

CREATE OR REPLACE VIEW contabilidad.v_valor_existencias AS
SELECT 'LOTE'::text AS origen, l.id_lote AS id_origen, l.id_bien, l.fecha_compra AS fecha,
       COALESCE(l.costo_compra_total,
         round(l.cantidad_compra * COALESCE(l.costo_compra_unitario, l.precio_compra_unitario, b.costo_referencia, 0), 2))::numeric(18,2) AS valor,
       l.cantidad_compra::numeric AS cantidad, l.id_proveedor_compra::bigint AS id_proveedor,
       COALESCE(c.id_transaccion, r.id_transaccion) AS id_transaccion,
       c.id_compra IS NOT NULL OR r.id_regularizacion IS NOT NULL AS documentado, r.decision
  FROM inventario.v_stock_bien_lote s
  JOIN inventario.bien_lote l ON l.id_lote = s.id_lote
  JOIN inventario.bien b ON b.id_bien = l.id_bien
  LEFT JOIN contabilidad.compra c ON c.id_lote = l.id_lote
  LEFT JOIN contabilidad.regularizacion r ON r.origen = 'LOTE' AND r.id_origen = l.id_lote AND r.estado = 'VIGENTE'
UNION ALL
SELECT 'MOVIMIENTO', m.id_movimiento, m.id_bien, (m.fecha_movimiento AT TIME ZONE 'America/La_Paz')::date,
       (f.signo * COALESCE(m.costo_total, round(m.cantidad * COALESCE(m.costo_unitario, l.costo_compra_unitario,
         l.precio_compra_unitario, b.costo_referencia, 0), 2)))::numeric(18,2),
       f.signo * m.cantidad, NULL, COALESCE(m.id_transaccion, r.id_transaccion),
       m.id_transaccion IS NOT NULL OR m.id_ajuste IS NOT NULL OR r.id_regularizacion IS NOT NULL
         OR EXISTS (SELECT 1 FROM contabilidad.compra c WHERE m.id_movimiento IN (c.id_movimiento, c.id_movimiento_anulacion)),
       r.decision
  FROM inventario.movimiento_detalle m
  JOIN inventario.bien b ON b.id_bien = m.id_bien
  LEFT JOIN inventario.bien_lote l ON l.id_lote = m.id_lote
  LEFT JOIN contabilidad.regularizacion r ON r.origen = 'MOVIMIENTO' AND r.id_origen = m.id_movimiento AND r.estado = 'VIGENTE'
  CROSS JOIN LATERAL (SELECT inventario.fn_signo_movimiento(
    m.tipo_movimiento, m.id_espacio_entrada, m.id_espacio_salida, m.estado_registro) AS signo) f
 WHERE f.signo <> 0;
COMMENT ON VIEW contabilidad.v_valor_existencias IS
  'Lo que suma o resta valor al inventario y el asiento que lo respalda. Sumado da lo mismo que v_stock_bien.valor_total.';

CREATE OR REPLACE VIEW contabilidad.v_movimiento_sin_asiento AS
SELECT v.origen, v.id_origen, v.fecha, b.nombre::text AS detalle, p.nombre_proveedor::text AS titular, v.cantidad, abs(v.valor) AS importe,
       CASE WHEN v.valor > 0 THEN 'ENTRA' ELSE 'SALE' END AS sentido
  FROM contabilidad.v_valor_existencias v
  JOIN inventario.bien b ON b.id_bien = v.id_bien
  LEFT JOIN persona.proveedor p ON p.id_proveedor = v.id_proveedor
 WHERE NOT v.documentado AND v.valor <> 0
UNION ALL
SELECT 'DEUDA', d.id_deuda, d.fecha_inicio, COALESCE(d.observaciones, 'Deuda del centro'), p.nombre_proveedor, NULL, d.monto_inicial, 'ENTRA'
  FROM deuda.deuda d JOIN persona.proveedor p USING (id_proveedor)
 WHERE d.motivo IS NULL
UNION ALL
SELECT 'CUOTA', g.id_pago, g.fecha_pago, COALESCE(g.observaciones, 'Cuota pagada'), p.nombre_proveedor, NULL,
       COALESCE(g.capital_amortizado, 0) + COALESCE(g.interes_pagado, 0) + COALESCE(g.seguro_desgravamen_pagado, 0)
         + COALESCE(g.otros_recargos_pagados, 0), 'SALE'
  FROM deuda.pago g JOIN deuda.deuda d USING (id_deuda) JOIN persona.proveedor p USING (id_proveedor)
 WHERE g.id_transaccion IS NULL AND NOT EXISTS (
   SELECT 1 FROM contabilidad.regularizacion r WHERE r.origen = 'CUOTA' AND r.id_origen = g.id_pago AND r.estado = 'VIGENTE');
COMMENT ON VIEW contabilidad.v_movimiento_sin_asiento IS 'Compras, existencias, deudas y cuotas sin asiento que esperan la decisión del contador.';

-- ── Lo documentado no se edita por fuera ─────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION inventario.fn_proteger_lote_documentado()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  -- Fijar el costo que se tomaba de la referencia (040) no cambia el valor del lote.
  v_costo constant boolean := TG_OP = 'UPDATE' AND NEW.costo_compra_unitario IS DISTINCT FROM OLD.costo_compra_unitario
    AND (OLD.costo_compra_unitario IS NOT NULL OR OLD.precio_compra_unitario IS NOT NULL);
BEGIN
  IF NOT EXISTS (SELECT 1 FROM contabilidad.compra c WHERE c.id_lote = OLD.id_lote)
     AND NOT EXISTS (SELECT 1 FROM contabilidad.regularizacion r
                      WHERE r.origen = 'LOTE' AND r.id_origen = OLD.id_lote AND r.estado = 'VIGENTE') THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'UPDATE' AND NOT v_costo
     AND (NEW.id_bien, NEW.cantidad_compra, NEW.costo_compra_total, NEW.precio_compra_unitario, NEW.fecha_compra, NEW.id_proveedor_compra)
         IS NOT DISTINCT FROM
         (OLD.id_bien, OLD.cantidad_compra, OLD.costo_compra_total, OLD.precio_compra_unitario, OLD.fecha_compra, OLD.id_proveedor_compra)
     AND (lower(COALESCE(NEW.estado_registro, 'activo')) = 'activo' OR lower(COALESCE(OLD.estado_registro, 'activo')) <> 'activo'
          OR inventario.fn_saldo_existencias(OLD.id_bien, OLD.id_lote) = 0) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
    MESSAGE = format('El ingreso %s ya está en contabilidad: no se edita ni se da de baja con existencias. Anula la compra, o corrige las existencias contándolas.', OLD.lote_codigo);
END $fn$;
CREATE OR REPLACE TRIGGER trg_documento_lote BEFORE UPDATE OR DELETE ON inventario.bien_lote
  FOR EACH ROW EXECUTE FUNCTION inventario.fn_proteger_lote_documentado();

-- Va antes que trg_movimiento_antes (orden alfabético): su mensaje dice qué documento anular.
CREATE OR REPLACE FUNCTION inventario.fn_proteger_movimiento_documentado()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_antes jsonb := to_jsonb(OLD);
  v_despues jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(NEW) END;
BEGIN
  IF OLD.costo_total IS NULL THEN
    v_antes := v_antes - 'costo_total';
    v_despues := v_despues - 'costo_total';
  END IF;
  IF v_despues = v_antes THEN RETURN NEW; END IF;
  IF OLD.id_ajuste IS NOT NULL
     OR EXISTS (SELECT 1 FROM contabilidad.compra c WHERE OLD.id_movimiento IN (c.id_movimiento, c.id_movimiento_anulacion))
     OR EXISTS (SELECT 1 FROM contabilidad.regularizacion r
                 WHERE r.origen = 'MOVIMIENTO' AND r.id_origen = OLD.id_movimiento AND r.estado = 'VIGENTE') THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
      MESSAGE = 'Este movimiento es parte de una compra o de una corrección ya contabilizada. Anula ese documento.';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $fn$;
CREATE OR REPLACE TRIGGER trg_documento_movimiento BEFORE UPDATE OR DELETE ON inventario.movimiento_detalle
  FOR EACH ROW EXECUTE FUNCTION inventario.fn_proteger_movimiento_documentado();

CREATE OR REPLACE FUNCTION deuda.fn_proteger_pago_revisado()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  c_libres constant text[] := ARRAY['observaciones', 'fecha_modificacion', 'version_registro'];
BEGIN
  IF (TG_OP = 'DELETE' OR to_jsonb(NEW) - c_libres IS DISTINCT FROM to_jsonb(OLD) - c_libres)
     AND EXISTS (SELECT 1 FROM contabilidad.regularizacion r
                  WHERE r.origen = 'CUOTA' AND r.id_origen = OLD.id_pago AND r.estado = 'VIGENTE') THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
      MESSAGE = 'El contador ya revisó esta cuota: para cambiarla, primero se anula su decisión.';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $fn$;
CREATE OR REPLACE TRIGGER trg_documento_pago_revisado BEFORE UPDATE OR DELETE ON deuda.pago
  FOR EACH ROW EXECUTE FUNCTION deuda.fn_proteger_pago_revisado();
