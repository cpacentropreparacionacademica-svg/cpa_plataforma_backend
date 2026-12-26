-- 091_compras_y_existencias.sql
-- Propósito:
--   La compra, el pago al proveedor y la corrección de existencias son documentos con número,
--   autor y asiento. Hasta aquí la compra solo sumaba existencias: la venta sacaba del mayor un
--   costo que nunca había entrado.
--
-- Reglas:
--   * VENTA entra a existencias por lo que costó; USO va a gasto; ACTIVO, a mobiliario o equipo.
--   * El lote guarda el costo total de la compra al centavo: lo que entra al inventario es lo
--     mismo que se cargó en el asiento, y la venta sale de ahí.
--   * pagado en efectivo + pagado por banco + por pagar = total. Lo que queda por pagar exige
--     proveedor, y no se le puede pagar más de lo que se le debe.
--   * Un documento no se edita: se anula. Con importe, exige asiento.
--
-- Datos: no modifica filas ni contabiliza compras anteriores (094 las lista). Repetible.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['persona.persona', 'persona.proveedor', 'contabilidad.cuenta',
  'contabilidad.transaccion', 'inventario.bien', 'inventario.bien_lote', 'inventario.movimiento_detalle'], 'ACCESS EXCLUSIVE');

ALTER TABLE inventario.bien_lote ADD COLUMN IF NOT EXISTS costo_compra_total numeric(18,2)
  CONSTRAINT ck_bien_lote_costo_total CHECK (costo_compra_total >= 0 AND costo_compra_total <> 'NaN');
COMMENT ON COLUMN inventario.bien_lote.costo_compra_total IS
  'Lo que costó toda la compra, al centavo. Vacío en lo anterior: ahí vale cantidad por costo unitario.';

-- La misma vista de la 040, con el costo total del lote cuando se conoce.
CREATE OR REPLACE VIEW inventario.v_stock_bien_lote AS
WITH movimientos AS (
  SELECT md.id_bien, md.id_lote, SUM(md.cantidad * f.signo) AS cantidad_neta,
         SUM(f.signo * COALESCE(md.costo_total, round(md.cantidad * COALESCE(
           md.costo_unitario, l.costo_compra_unitario, l.precio_compra_unitario, b.costo_referencia, 0), 2))) AS valor_neto
    FROM inventario.movimiento_detalle md
    JOIN inventario.bien b ON b.id_bien = md.id_bien
    JOIN inventario.bien_lote l ON l.id_lote = md.id_lote
    CROSS JOIN LATERAL (SELECT inventario.fn_signo_movimiento(
      md.tipo_movimiento, md.id_espacio_entrada, md.id_espacio_salida, md.estado_registro) AS signo) f
   GROUP BY md.id_bien, md.id_lote
)
SELECT l.id_lote, l.id_bien, b.sku, b.nombre, l.lote_codigo, l.fecha_compra, l.fecha_vencimiento,
       COALESCE(l.costo_compra_unitario, l.precio_compra_unitario, b.costo_referencia, 0)::numeric(18,6) AS costo_unitario,
       l.cantidad_compra::numeric(18,6) AS cantidad_apertura,
       COALESCE(m.cantidad_neta, 0)::numeric(18,6) AS cantidad_movimientos,
       (l.cantidad_compra + COALESCE(m.cantidad_neta, 0))::numeric(18,6) AS cantidad_disponible,
       (COALESCE(l.costo_compra_total,
          round(l.cantidad_compra * COALESCE(l.costo_compra_unitario, l.precio_compra_unitario, b.costo_referencia, 0), 2))
         + COALESCE(m.valor_neto, 0))::numeric(18,2) AS valor_libros
  FROM inventario.bien_lote l
  JOIN inventario.bien b ON b.id_bien = l.id_bien
  LEFT JOIN movimientos m ON m.id_bien = l.id_bien AND m.id_lote = l.id_lote
 WHERE lower(COALESCE(l.estado_registro, 'activo')) = 'activo'
    OR (m.id_lote IS NOT NULL AND l.cantidad_compra + m.cantidad_neta = 0);

-- ── Compra ───────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS contabilidad.compra (
  id_compra       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero          varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^CO-[0-9]{4}-[0-9]{4,}$'),
  fecha           date NOT NULL,
  destino         varchar(10) NOT NULL CHECK (destino IN ('VENTA', 'USO', 'ACTIVO')),
  id_proveedor    bigint REFERENCES persona.proveedor (id_proveedor),
  detalle         varchar(200) NOT NULL,
  cantidad        integer CHECK (cantidad > 0),
  id_bien         bigint REFERENCES inventario.bien (id_bien),
  id_lote         bigint UNIQUE REFERENCES inventario.bien_lote (id_lote),
  id_movimiento   bigint UNIQUE REFERENCES inventario.movimiento_detalle (id_movimiento),
  -- Qué tipo de gasto o de equipo se eligió, y la cuenta que tenía ese día.
  clasificacion   text,
  id_cuenta       bigint NOT NULL REFERENCES contabilidad.cuenta (id_cuenta),
  total           numeric(14,2) NOT NULL CHECK (total >= 0),
  efectivo        numeric(14,2) NOT NULL DEFAULT 0 CHECK (efectivo >= 0),
  banco           numeric(14,2) NOT NULL DEFAULT 0 CHECK (banco >= 0),
  por_pagar       numeric(14,2) NOT NULL DEFAULT 0 CHECK (por_pagar >= 0),
  -- La que recibió lo que quedó por pagar: el pago baja esa, aunque después se configure otra.
  id_cuenta_por_pagar bigint REFERENCES contabilidad.cuenta (id_cuenta),
  fecha_limite    date,
  id_transaccion  bigint UNIQUE REFERENCES contabilidad.transaccion (id_transaccion),
  estado          varchar(10) NOT NULL DEFAULT 'VIGENTE' CHECK (estado IN ('VIGENTE', 'ANULADO')),
  id_transaccion_anulacion bigint UNIQUE REFERENCES contabilidad.transaccion (id_transaccion),
  id_movimiento_anulacion  bigint UNIQUE REFERENCES inventario.movimiento_detalle (id_movimiento),
  motivo_anulacion text,
  anulado_en      timestamptz,
  anulado_por     bigint REFERENCES persona.persona (id_persona),
  id_usuario_creador bigint REFERENCES persona.persona (id_persona),
  -- La hora real, no la de inicio de la transacción: se compara con las salidas del producto.
  fecha_registro  timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT ck_compra_pago CHECK (efectivo + banco + por_pagar = total),
  CONSTRAINT ck_compra_proveedor CHECK (por_pagar = 0 OR (id_proveedor IS NOT NULL AND id_cuenta_por_pagar IS NOT NULL)),
  CONSTRAINT ck_compra_con_asiento CHECK ((id_transaccion IS NULL) = (total = 0)),
  CONSTRAINT ck_compra_existencias CHECK (CASE destino
    WHEN 'VENTA' THEN id_bien IS NOT NULL AND cantidad IS NOT NULL AND (id_lote IS NULL) <> (id_movimiento IS NULL)
    WHEN 'USO' THEN clasificacion IS NOT NULL AND ((id_bien IS NULL AND id_lote IS NULL AND id_movimiento IS NULL)
      OR (id_bien IS NOT NULL AND cantidad IS NOT NULL AND (id_lote IS NULL) <> (id_movimiento IS NULL)))
    ELSE clasificacion IS NOT NULL AND id_bien IS NULL AND id_lote IS NULL AND id_movimiento IS NULL END),
  CONSTRAINT ck_compra_anulacion CHECK ((estado = 'ANULADO') = (motivo_anulacion IS NOT NULL AND anulado_en IS NOT NULL)
    AND (estado = 'ANULADO' OR id_transaccion_anulacion IS NULL))
);
COMMENT ON TABLE contabilidad.compra IS 'Lo que el centro compró, cómo lo pagó y su asiento. No se edita: se anula.';
CREATE INDEX IF NOT EXISTS ix_compra_proveedor ON contabilidad.compra (id_proveedor, fecha, id_compra) WHERE por_pagar > 0;
CREATE INDEX IF NOT EXISTS ix_compra_fecha ON contabilidad.compra (fecha DESC, id_compra DESC);
CREATE INDEX IF NOT EXISTS ix_compra_bien ON contabilidad.compra (id_bien) WHERE id_bien IS NOT NULL;

-- ── Pago al proveedor ────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS contabilidad.pago_proveedor (
  id_pago_proveedor bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero          varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^PP-[0-9]{4}-[0-9]{4,}$'),
  fecha           date NOT NULL,
  id_proveedor    bigint NOT NULL REFERENCES persona.proveedor (id_proveedor),
  importe         numeric(14,2) NOT NULL CHECK (importe > 0),
  medio           varchar(10) NOT NULL CHECK (medio IN ('EFECTIVO', 'BANCO')),
  detalle         varchar(200),
  id_transaccion  bigint NOT NULL UNIQUE REFERENCES contabilidad.transaccion (id_transaccion),
  estado          varchar(10) NOT NULL DEFAULT 'VIGENTE' CHECK (estado IN ('VIGENTE', 'ANULADO')),
  id_transaccion_anulacion bigint UNIQUE REFERENCES contabilidad.transaccion (id_transaccion),
  motivo_anulacion text,
  anulado_en      timestamptz,
  anulado_por     bigint REFERENCES persona.persona (id_persona),
  id_usuario_creador bigint REFERENCES persona.persona (id_persona),
  fecha_registro  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_pago_proveedor_anulacion CHECK ((estado = 'ANULADO') = (id_transaccion_anulacion IS NOT NULL))
);
COMMENT ON TABLE contabilidad.pago_proveedor IS 'Dinero que se entregó a un proveedor por compras que quedaron por pagar.';
CREATE INDEX IF NOT EXISTS ix_pago_proveedor ON contabilidad.pago_proveedor (id_proveedor, fecha DESC);

CREATE TABLE IF NOT EXISTS contabilidad.pago_proveedor_compra (
  id_pago_proveedor bigint NOT NULL REFERENCES contabilidad.pago_proveedor (id_pago_proveedor),
  id_compra         bigint NOT NULL REFERENCES contabilidad.compra (id_compra),
  importe           numeric(14,2) NOT NULL CHECK (importe > 0),
  PRIMARY KEY (id_pago_proveedor, id_compra)
);
COMMENT ON TABLE contabilidad.pago_proveedor_compra IS 'Cuánto de cada pago cubre cada compra.';
CREATE INDEX IF NOT EXISTS ix_pago_proveedor_compra ON contabilidad.pago_proveedor_compra (id_compra);

CREATE OR REPLACE VIEW contabilidad.v_compra_saldo AS
SELECT c.id_compra, c.id_proveedor, c.por_pagar, COALESCE(p.pagado, 0) AS pagado,
       CASE WHEN c.estado = 'VIGENTE' THEN c.por_pagar - COALESCE(p.pagado, 0) ELSE 0 END AS saldo
  FROM contabilidad.compra c
  LEFT JOIN LATERAL (
    SELECT SUM(a.importe) AS pagado FROM contabilidad.pago_proveedor_compra a
      JOIN contabilidad.pago_proveedor p USING (id_pago_proveedor)
     WHERE a.id_compra = c.id_compra AND p.estado = 'VIGENTE') p ON true;
COMMENT ON VIEW contabilidad.v_compra_saldo IS 'Cuánto queda por pagar de cada compra.';

CREATE OR REPLACE FUNCTION contabilidad.fn_pago_dentro_del_saldo()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_saldo numeric;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
      MESSAGE = 'Lo que cubrió un pago no se cambia. Anula el pago y regístralo de nuevo.';
  END IF;
  -- Dos pagos a la vez: el segundo espera y encuentra este saldo.
  PERFORM 1 FROM contabilidad.compra WHERE id_compra = NEW.id_compra FOR NO KEY UPDATE;
  SELECT s.saldo INTO v_saldo FROM contabilidad.v_compra_saldo s
    JOIN contabilidad.pago_proveedor p ON p.id_proveedor = s.id_proveedor AND p.id_pago_proveedor = NEW.id_pago_proveedor
   WHERE s.id_compra = NEW.id_compra;
  IF v_saldo IS NULL OR NEW.importe > v_saldo THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_pago_mayor_al_saldo', COLUMN = 'importe',
      MESSAGE = format('De esa compra solo se deben Bs %s.', COALESCE(v_saldo, 0));
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_pago_dentro_del_saldo BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.pago_proveedor_compra
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_pago_dentro_del_saldo();

-- ── Corrección de existencias ────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS contabilidad.ajuste_existencias (
  id_ajuste       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero          varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^AJ-[0-9]{4}-[0-9]{4,}$'),
  fecha           date NOT NULL,
  id_bien         bigint NOT NULL REFERENCES inventario.bien (id_bien),
  antes           numeric(18,6) NOT NULL,
  contadas        numeric(18,6) NOT NULL CHECK (contadas >= 0),
  -- Costo de la diferencia: positivo si sobró, negativo si faltó. Cero si esas unidades no tenían costo.
  importe         numeric(14,2) NOT NULL,
  motivo          varchar(300) NOT NULL CHECK (length(btrim(motivo)) >= 3),
  id_transaccion  bigint UNIQUE REFERENCES contabilidad.transaccion (id_transaccion),
  estado          varchar(10) NOT NULL DEFAULT 'VIGENTE' CHECK (estado IN ('VIGENTE', 'ANULADO')),
  id_transaccion_anulacion bigint UNIQUE REFERENCES contabilidad.transaccion (id_transaccion),
  motivo_anulacion text,
  anulado_en      timestamptz,
  anulado_por     bigint REFERENCES persona.persona (id_persona),
  id_usuario_creador bigint REFERENCES persona.persona (id_persona),
  fecha_registro  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_ajuste_cambia CHECK (antes <> contadas AND (importe = 0 OR sign(importe) = sign(contadas - antes))),
  CONSTRAINT ck_ajuste_con_asiento CHECK ((id_transaccion IS NULL) = (importe = 0))
);
COMMENT ON TABLE contabilidad.ajuste_existencias IS 'Diferencia entre lo contado y lo que decía el sistema, con su motivo y su asiento.';
CREATE INDEX IF NOT EXISTS ix_ajuste_existencias_bien ON contabilidad.ajuste_existencias (id_bien, id_ajuste DESC);

ALTER TABLE inventario.movimiento_detalle ADD COLUMN IF NOT EXISTS id_ajuste bigint
  CONSTRAINT movimiento_detalle_id_ajuste_fkey REFERENCES contabilidad.ajuste_existencias (id_ajuste);
CREATE INDEX IF NOT EXISTS ix_movimiento_detalle_ajuste ON inventario.movimiento_detalle (id_ajuste) WHERE id_ajuste IS NOT NULL;

-- ── ¿Ya se usó lo que entró? ─────────────────────────────────────────────────────────────

-- La 040 anota la hora en que empezó la transacción, antes de esperar por el producto. Quien esperó
-- usó un costo que no existía a esa hora: aquí se anota la de cuando ya le tocó el turno.
CREATE OR REPLACE FUNCTION inventario.fn_movimiento_momento()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  NEW.fecha_registro := clock_timestamp();
  RETURN NEW;
END $fn$;
-- Corre después de trg_movimiento_antes (orden alfabético), que es quien bloquea el producto.
CREATE OR REPLACE TRIGGER trg_movimiento_momento BEFORE INSERT ON inventario.movimiento_detalle
  FOR EACH ROW EXECUTE FUNCTION inventario.fn_movimiento_momento();

-- Con costo promedio basta una salida posterior: se llevó parte de este costo. Con PEPS o UEPS,
-- una del mismo lote. No cuentan las que se devolvieron ni las que solo deshacen otra entrada.
CREATE OR REPLACE FUNCTION inventario.fn_entrada_usada(p_bien bigint, p_lote bigint, p_movimiento bigint, p_registro timestamptz)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM inventario.movimiento_detalle m JOIN inventario.bien b ON b.id_bien = m.id_bien
     WHERE m.id_bien = p_bien AND m.id_movimiento IS DISTINCT FROM p_movimiento
       AND inventario.fn_signo_movimiento(m.tipo_movimiento, m.id_espacio_entrada, m.id_espacio_salida, m.estado_registro) < 0
       AND m.id_movimiento_origen IS NULL
       AND NOT EXISTS (SELECT 1 FROM inventario.movimiento_detalle d WHERE d.id_movimiento_origen = m.id_movimiento)
       AND NOT EXISTS (SELECT 1 FROM contabilidad.compra c WHERE c.id_movimiento_anulacion = m.id_movimiento)
       AND COALESCE(m.fecha_registro, m.fecha_movimiento) >= p_registro
       AND (COALESCE(b.metodo_valuacion, 'PROM') = 'PROM' OR m.id_lote IS NOT DISTINCT FROM p_lote));
$fn$;

-- ── Protección ───────────────────────────────────────────────────────────────────────────

DO $do$
DECLARE
  v_tabla text;
BEGIN
  FOREACH v_tabla IN ARRAY ARRAY['compra', 'pago_proveedor', 'ajuste_existencias'] LOOP
    EXECUTE format('CREATE OR REPLACE TRIGGER trg_documento_solo_se_anula BEFORE UPDATE OR DELETE ON contabilidad.%I '
      || 'FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_documento_solo_se_anula()', v_tabla);
  END LOOP;
  FOREACH v_tabla IN ARRAY ARRAY['compra', 'pago_proveedor', 'pago_proveedor_compra', 'ajuste_existencias'] LOOP
    EXECUTE format('CREATE OR REPLACE TRIGGER trg_impedir_vaciado BEFORE TRUNCATE ON contabilidad.%I '
      || 'FOR EACH STATEMENT EXECUTE FUNCTION contabilidad.fn_impedir_vaciado()', v_tabla);
    PERFORM seguridad.fn_auditar_tabla(format('contabilidad.%I', v_tabla)::regclass);
  END LOOP;
END $do$;
