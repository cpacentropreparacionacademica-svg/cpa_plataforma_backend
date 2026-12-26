-- 055_cierre_de_caja.sql
-- Propósito:
--   Cierre de caja (arqueo) por cajero, tienda y día. Lo esperado sale de las ventas y
--   anulaciones del cajero, más el fondo de cambio con que empezó; él declara lo que contó en
--   efectivo y queda la diferencia.
--
-- Reglas:
--   * Un cierre es un documento: lleva número, no se edita ni se borra. Se revisa o se reabre;
--     tras reabrir se cierra de nuevo con otro documento y el anterior se conserva.
--   * `cierre_caja_movimiento` guarda qué movimientos se contaron. Lo que aparezca en ese día y
--     caja sin estar ahí es posterior al cierre. No hay marca que alguien pueda olvidar poner.
--   * Quien vende y quien cierra toman el turno de la misma caja: el cierre espera a la venta
--     en curso y la incluye; la que empieza después queda como posterior.
--   * Al confirmar, la base comprueba que lo declarado como esperado sea lo que hay en la caja,
--     también si el cierre se escribió con SQL directo.
--   * La diferencia no genera asiento: la decide el contador (src/modules/caja/README.md).
--
-- Datos: no modifica filas. Los días anteriores aparecen como sin cerrar. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['persona.persona', 'contabilidad.transaccion',
  'contabilidad.transaccion_venta', 'infraestructura.tienda'], 'SHARE ROW EXCLUSIVE');

CREATE TABLE IF NOT EXISTS contabilidad.cierre_caja (
  id_cierre            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero               varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^CC-[0-9]{4}-[0-9]{4,}$'),
  id_cajero            bigint NOT NULL REFERENCES persona.persona (id_persona),
  id_tienda            bigint NOT NULL REFERENCES infraestructura.tienda (id_tienda),
  fecha                date NOT NULL,
  ventas               integer NOT NULL CHECK (ventas >= 0),
  anulaciones          integer NOT NULL CHECK (anulaciones >= 0),
  -- Con cuánto cambio empezó el cajón: lo dice el cajero.
  fondo_cambio         numeric(14,2) NOT NULL DEFAULT 0 CHECK (fondo_cambio >= 0),
  -- Cobrado menos anulado. Puede ser negativo: un día en que solo se devolvió dinero de ventas anteriores.
  efectivo_cobrado     numeric(14,2) NOT NULL,
  efectivo_esperado    numeric(14,2) GENERATED ALWAYS AS (fondo_cambio + efectivo_cobrado) STORED,
  qr_esperado          numeric(14,2) NOT NULL,
  efectivo_contado     numeric(14,2) NOT NULL CHECK (efectivo_contado >= 0),
  diferencia           numeric(14,2) GENERATED ALWAYS AS (efectivo_contado - fondo_cambio - efectivo_cobrado) STORED,
  motivo_diferencia    text,
  estado               varchar(12) NOT NULL DEFAULT 'CERRADO' CHECK (estado IN ('CERRADO', 'REVISADO', 'REABIERTO')),
  cerrado_en           timestamptz NOT NULL DEFAULT clock_timestamp(),
  revisado_en          timestamptz,
  revisado_por         bigint REFERENCES persona.persona (id_persona),
  nota_revision        text,
  posteriores_revisados integer NOT NULL DEFAULT 0,
  reabierto_en         timestamptz,
  reabierto_por        bigint REFERENCES persona.persona (id_persona),
  motivo_reapertura    text,
  fecha_registro       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_cierre_caja_motivo CHECK (
    efectivo_contado = fondo_cambio + efectivo_cobrado OR length(btrim(COALESCE(motivo_diferencia, ''))) >= 3),
  CONSTRAINT ck_cierre_caja_revision CHECK (
    estado <> 'REVISADO' OR (revisado_en IS NOT NULL AND revisado_por IS NOT NULL)),
  CONSTRAINT ck_cierre_caja_reapertura CHECK (
    estado <> 'REABIERTO' OR (reabierto_en IS NOT NULL AND reabierto_por IS NOT NULL
      AND length(btrim(COALESCE(motivo_reapertura, ''))) >= 3)),
  CONSTRAINT ck_cierre_caja_funciones CHECK (
    revisado_por IS DISTINCT FROM id_cajero AND reabierto_por IS DISTINCT FROM id_cajero)
);
COMMENT ON TABLE contabilidad.cierre_caja IS
  'Arqueo de un cajero en una tienda y un día. Documento: no se edita, se revisa o se reabre.';
COMMENT ON COLUMN contabilidad.cierre_caja.posteriores_revisados IS
  'Cuántos movimientos posteriores al cierre había al revisarlo: si aparecen más, vuelve a pedir revisión.';

CREATE UNIQUE INDEX IF NOT EXISTS uq_cierre_caja_vigente
  ON contabilidad.cierre_caja (id_cajero, id_tienda, fecha) WHERE estado <> 'REABIERTO';
CREATE INDEX IF NOT EXISTS ix_cierre_caja_fecha ON contabilidad.cierre_caja (fecha DESC, id_cierre DESC);

CREATE TABLE IF NOT EXISTS contabilidad.cierre_caja_movimiento (
  id_cierre      bigint NOT NULL REFERENCES contabilidad.cierre_caja (id_cierre),
  -- Sin clave foránea a propósito: un asiento contabilizado no se borra, y comprobarla haría
  -- esperar al cierre por quien está anulando esa venta, que a su vez espera al cierre.
  id_transaccion bigint NOT NULL,
  tipo           varchar(10) NOT NULL CHECK (tipo IN ('COBRO', 'ANULACION')),
  efectivo       numeric(14,2) NOT NULL,
  qr             numeric(14,2) NOT NULL,
  PRIMARY KEY (id_cierre, id_transaccion)
);
COMMENT ON TABLE contabilidad.cierre_caja_movimiento IS 'Ventas y anulaciones que se contaron en cada cierre de caja.';
CREATE INDEX IF NOT EXISTS ix_cierre_caja_movimiento_transaccion ON contabilidad.cierre_caja_movimiento (id_transaccion);
CREATE INDEX IF NOT EXISTS ix_transaccion_reverso_fecha
  ON contabilidad.transaccion (fecha_transaccion) WHERE id_transaccion_revertida IS NOT NULL;

-- ── Qué mueve una caja ───────────────────────────────────────────────────────────────────

-- La anulación la hace contabilidad, pero saca dinero de la caja de quien vendió: con signo
-- contrario y en su propia fecha. Una venta antigua sin autor no es de nadie.
CREATE OR REPLACE VIEW contabilidad.v_movimiento_caja AS
SELECT m.id, m.tipo, m.id_venta, m.fecha, m.fecha_registro, m.glosa, m.efectivo, m.qr, m.moneda, m.cajero, m.id_tienda,
       c.id_cierre,
       (c.id_cierre IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM contabilidad.cierre_caja_movimiento d
          WHERE d.id_cierre = c.id_cierre AND d.id_transaccion = m.id)) AS posterior
  FROM (
    SELECT t.id_transaccion AS id, 'COBRO'::text AS tipo, t.id_transaccion AS id_venta, t.fecha_transaccion AS fecha,
           t.fecha_registro, t.glosa, v.monto_efectivo AS efectivo, v.monto_qr AS qr, v.moneda,
           t.id_usuario_creador AS cajero, v.id_tienda
      FROM contabilidad.transaccion t
      JOIN contabilidad.transaccion_venta v ON v.id_transaccion = t.id_transaccion
     WHERE t.sub_tipo_transaccion = 'VENTA_PRODUCTO_TIENDA'
    UNION ALL
    SELECT r.id_transaccion, 'ANULACION', t.id_transaccion, r.fecha_transaccion,
           r.fecha_registro, r.glosa, -v.monto_efectivo, -v.monto_qr, v.moneda, t.id_usuario_creador, v.id_tienda
      FROM contabilidad.transaccion t
      JOIN contabilidad.transaccion_venta v ON v.id_transaccion = t.id_transaccion
      JOIN contabilidad.transaccion r ON r.id_transaccion_revertida = t.id_transaccion
       AND LOWER(COALESCE(r.estado_registro, 'activo')) = 'activo'
     WHERE t.sub_tipo_transaccion = 'VENTA_PRODUCTO_TIENDA') m
  LEFT JOIN contabilidad.cierre_caja c
    ON c.id_cajero = m.cajero AND c.id_tienda = m.id_tienda AND c.fecha = m.fecha AND c.estado <> 'REABIERTO';
COMMENT ON VIEW contabilidad.v_movimiento_caja IS
  'Dinero que entra y sale de la caja de cada cajero. id_cierre: el vigente de ese día; posterior: no se contó en él.';

-- ── Turno de la caja ─────────────────────────────────────────────────────────────────────

-- Compartido para vender o anular; exclusivo para cerrar. Dura hasta el fin de la transacción.
CREATE OR REPLACE FUNCTION contabilidad.fn_caja_turno(p_cajero bigint, p_tienda bigint, p_fecha date, p_exclusivo boolean)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_clave bigint := hashtextextended(format('cpa.caja:%s/%s/%s', p_cajero, p_tienda, p_fecha - DATE '2000-01-01'), 0);
BEGIN
  IF p_exclusivo THEN
    PERFORM pg_advisory_xact_lock(v_clave);
  ELSE
    PERFORM pg_advisory_xact_lock_shared(v_clave);
  END IF;
END $fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_caja_turno_de_venta()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  -- En una anulación manda la fecha del asiento inverso, pero la caja es la de la venta.
  v_anulacion constant boolean := TG_TABLE_NAME = 'transaccion';
  v_venta constant bigint := CASE WHEN v_anulacion THEN (to_jsonb(NEW)->>'id_transaccion_revertida')::bigint
                                  ELSE NEW.id_transaccion END;
  v record;
BEGIN
  SELECT t.id_usuario_creador AS cajero, t.fecha_transaccion AS fecha, s.id_tienda INTO v
    FROM contabilidad.transaccion t JOIN contabilidad.transaccion_venta s ON s.id_transaccion = t.id_transaccion
   WHERE t.id_transaccion = v_venta AND t.sub_tipo_transaccion = 'VENTA_PRODUCTO_TIENDA'
     AND t.id_usuario_creador IS NOT NULL AND s.id_tienda IS NOT NULL;
  IF FOUND THEN
    PERFORM contabilidad.fn_caja_turno(v.cajero, v.id_tienda,
      CASE WHEN v_anulacion THEN (to_jsonb(NEW)->>'fecha_transaccion')::date ELSE v.fecha END, false);
  END IF;
  RETURN NULL;
END $fn$;

CREATE OR REPLACE TRIGGER trg_caja_turno_venta AFTER INSERT ON contabilidad.transaccion_venta
  FOR EACH ROW WHEN (NEW.id_tienda IS NOT NULL) EXECUTE FUNCTION contabilidad.fn_caja_turno_de_venta();
CREATE OR REPLACE TRIGGER trg_caja_turno_anulacion AFTER INSERT ON contabilidad.transaccion
  FOR EACH ROW WHEN (NEW.id_transaccion_revertida IS NOT NULL) EXECUTE FUNCTION contabilidad.fn_caja_turno_de_venta();

-- ── Un cierre no se edita ────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION contabilidad.fn_proteger_cierre_caja()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  -- Las columnas calculadas todavía no tienen su valor en este trigger.
  c_revision constant text[] := ARRAY['efectivo_esperado', 'diferencia', 'estado', 'revisado_en', 'revisado_por', 'nota_revision', 'posteriores_revisados'];
  c_reapertura constant text[] := ARRAY['efectivo_esperado', 'diferencia', 'estado', 'reabierto_en', 'reabierto_por', 'motivo_reapertura'];
  v_antes jsonb := to_jsonb(OLD);
  v_despues jsonb;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_despues := to_jsonb(NEW);
    IF OLD.estado IN ('CERRADO', 'REVISADO') AND (
         (NEW.estado = 'REVISADO' AND (OLD.estado = 'CERRADO' OR NEW.posteriores_revisados <> OLD.posteriores_revisados)
          AND (v_despues - c_revision) = (v_antes - c_revision))
      OR (NEW.estado = 'REABIERTO' AND (v_despues - c_reapertura) = (v_antes - c_reapertura))) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cierre_caja_definitivo',
    MESSAGE = 'Un cierre de caja no se edita ni se elimina. Pide que lo reabran y ciérralo de nuevo.';
END $fn$;

CREATE OR REPLACE TRIGGER trg_proteger_cierre_caja BEFORE UPDATE OR DELETE ON contabilidad.cierre_caja
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_proteger_cierre_caja();

-- Lo contado se escribe junto con el cierre (comparten now()) y nunca después.
CREATE OR REPLACE FUNCTION contabilidad.fn_proteger_cierre_caja_movimiento()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  IF TG_OP = 'INSERT' AND EXISTS (
    SELECT 1 FROM contabilidad.cierre_caja c WHERE c.id_cierre = NEW.id_cierre AND c.fecha_registro = now()) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cierre_caja_definitivo',
    MESSAGE = 'Lo contado en un cierre de caja no se modifica.';
END $fn$;

CREATE OR REPLACE TRIGGER trg_proteger_cierre_caja_movimiento
  BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.cierre_caja_movimiento
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_proteger_cierre_caja_movimiento();

-- Un cierre nace cerrado y sin revisar, y cuenta todo lo de su caja: ni más, ni menos.
CREATE OR REPLACE FUNCTION contabilidad.fn_comprobar_cierre_caja()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v record;
BEGIN
  PERFORM contabilidad.fn_caja_turno(NEW.id_cajero, NEW.id_tienda, NEW.fecha, true);
  SELECT COUNT(*) FILTER (WHERE m.tipo = 'COBRO') AS ventas, COUNT(*) FILTER (WHERE m.tipo = 'ANULACION') AS anulaciones,
         COALESCE(SUM(m.efectivo), 0) AS efectivo, COALESCE(SUM(m.qr), 0) AS qr,
         COUNT(*) AS movimientos, COUNT(d.id_transaccion) AS contados
    INTO v
    FROM contabilidad.v_movimiento_caja m
    LEFT JOIN contabilidad.cierre_caja_movimiento d
      ON d.id_cierre = NEW.id_cierre AND d.id_transaccion = m.id AND d.tipo = m.tipo
     AND d.efectivo = m.efectivo AND d.qr = m.qr
   WHERE m.cajero = NEW.id_cajero AND m.id_tienda = NEW.id_tienda AND m.fecha = NEW.fecha;
  IF NEW.estado = 'CERRADO' AND NEW.revisado_por IS NULL AND NEW.reabierto_por IS NULL AND NEW.posteriores_revisados = 0
     AND v.movimientos > 0 AND v.contados = v.movimientos
     AND (SELECT COUNT(*) FROM contabilidad.cierre_caja_movimiento d WHERE d.id_cierre = NEW.id_cierre) = v.movimientos
     AND (v.ventas, v.anulaciones, v.efectivo, v.qr)
         = (NEW.ventas, NEW.anulaciones, NEW.efectivo_cobrado, NEW.qr_esperado) THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cierre_caja_completo',
    MESSAGE = 'El cierre no coincide con lo que se vendió y anuló en esa caja. No se guardó: vuelve a cerrarla.';
END $fn$;

DROP TRIGGER IF EXISTS trg_comprobar_cierre_caja ON contabilidad.cierre_caja;
CREATE CONSTRAINT TRIGGER trg_comprobar_cierre_caja AFTER INSERT ON contabilidad.cierre_caja
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_comprobar_cierre_caja();

CREATE OR REPLACE TRIGGER trg_impedir_vaciado BEFORE TRUNCATE ON contabilidad.cierre_caja
  FOR EACH STATEMENT EXECUTE FUNCTION contabilidad.fn_impedir_vaciado();
CREATE OR REPLACE TRIGGER trg_impedir_vaciado BEFORE TRUNCATE ON contabilidad.cierre_caja_movimiento
  FOR EACH STATEMENT EXECUTE FUNCTION contabilidad.fn_impedir_vaciado();

SELECT seguridad.fn_auditar_tabla('contabilidad.cierre_caja');
SELECT seguridad.fn_auditar_tabla('contabilidad.cierre_caja_movimiento');
