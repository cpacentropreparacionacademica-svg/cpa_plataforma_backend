-- 085_reglas_de_la_conciliacion.sql
-- Propósito:
--   Las reglas de la conciliación bancaria que no pueden depender de la pantalla ni de la API:
--   1. `v_libro_banco`: qué movimientos del libro se comparan con el banco. Los asientos de cierre y
--      apertura de gestión no cuentan: solo trasladan el saldo de un año a otro.
--   2. `fn_conciliacion_resumen`: el cuadre de un día. La usan la pantalla y el cierre.
--   3. Un grupo suma lo mismo de los dos lados, y cada movimiento está en un solo grupo vigente.
--   4. Un mes conciliado no cambia: ni extractos, ni emparejamientos, ni cuentas. Primero se reabre.
--
-- No modifica datos. Idempotente.

-- ── Qué se compara ───────────────────────────────────────────────────────────────────────

CREATE OR REPLACE VIEW contabilidad.v_libro_banco AS
SELECT m.id_movimiento, m.id_transaccion, m.id_cuenta, b.id_cuenta_bancaria, t.fecha_transaccion AS fecha,
       m.debe - m.haber AS importe, t.glosa, t.sub_tipo_transaccion, t.id_transaccion_revertida,
       -- Anterior al primer extracto: el banco ya lo incluía en su saldo inicial.
       COALESCE(p.trato = 'AJUSTE_INICIAL' OR a.clase = 'APERTURA_INICIAL' OR t.fecha_transaccion < b.desde
         OR t.sub_tipo_transaccion LIKE 'BALANCE\_APERTURA%', false) AS anterior,
       COALESCE(p.trato = 'EN_TRANSITO', false) AS inicial_pendiente,
       i.id_grupo
  FROM contabilidad.cuenta_bancaria b
  JOIN contabilidad.cuenta_bancaria_libro l ON l.id_cuenta_bancaria = b.id_cuenta_bancaria
  JOIN contabilidad.transaccion_movimiento_cuenta m ON m.id_cuenta = l.id_cuenta
  JOIN contabilidad.transaccion t ON t.id_transaccion = m.id_transaccion
  LEFT JOIN contabilidad.asiento_de_gestion a ON a.id_transaccion = t.id_transaccion
  LEFT JOIN contabilidad.conciliacion_partida_inicial p ON p.id_movimiento = m.id_movimiento
  LEFT JOIN contabilidad.conciliacion_item i ON i.id_movimiento = m.id_movimiento AND i.vigente
 WHERE lower(COALESCE(m.estado_registro, 'activo')) = 'activo' AND lower(COALESCE(t.estado_registro, 'activo')) = 'activo'
   AND (a.clase IS NULL OR a.clase IN ('APERTURA_INICIAL', 'AJUSTE'));
COMMENT ON VIEW contabilidad.v_libro_banco IS 'Movimientos del libro en las cuentas de cada banco, y con qué grupo se conciliaron.';

-- Saldo del banco + en tránsito − sin registrar = saldo del libro − diferencia de partida.
CREATE OR REPLACE FUNCTION contabilidad.fn_conciliacion_resumen(p_cuenta bigint, p_hasta date)
RETURNS TABLE (saldo_banco numeric, en_transito numeric, partidas_libro integer, sin_registrar numeric,
               partidas_banco integer, saldo_libro numeric, diferencia_inicial numeric)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  WITH libro AS (
    SELECT v.importe, v.anterior, v.inicial_pendiente,
           (NOT v.anterior OR v.inicial_pendiente) AND (v.id_grupo IS NULL OR g.hasta > p_hasta) AS pendiente
      FROM contabilidad.v_libro_banco v LEFT JOIN contabilidad.conciliacion_grupo g ON g.id_grupo = v.id_grupo
     WHERE v.id_cuenta_bancaria = p_cuenta AND v.fecha <= p_hasta),
  banco AS (
    SELECT m.importe, (i.id_grupo IS NULL OR g.hasta > p_hasta) AS pendiente
      FROM contabilidad.movimiento_banco m
      LEFT JOIN contabilidad.conciliacion_item i ON i.id_movimiento_banco = m.id_movimiento_banco AND i.vigente
      LEFT JOIN contabilidad.conciliacion_grupo g ON g.id_grupo = i.id_grupo
     WHERE m.id_cuenta_bancaria = p_cuenta AND m.vigente AND m.fecha <= p_hasta)
  SELECT b.saldo_inicial + k.total, l.transito, l.n, k.pendiente, k.n, l.total, l.inicial - b.saldo_inicial
    FROM contabilidad.cuenta_bancaria b,
         (SELECT COALESCE(SUM(importe), 0) AS total, COALESCE(SUM(importe) FILTER (WHERE pendiente), 0) AS transito,
                 (COUNT(*) FILTER (WHERE pendiente))::integer AS n,
                 COALESCE(SUM(importe) FILTER (WHERE anterior AND NOT inicial_pendiente), 0) AS inicial FROM libro) l,
         (SELECT COALESCE(SUM(importe), 0) AS total, COALESCE(SUM(importe) FILTER (WHERE pendiente), 0) AS pendiente,
                 (COUNT(*) FILTER (WHERE pendiente))::integer AS n FROM banco) k
   WHERE b.id_cuenta_bancaria = p_cuenta
$fn$;

-- ── Turno y meses cerrados ───────────────────────────────────────────────────────────────

-- De a uno por cuenta: subir, emparejar, deshacer, cerrar y reabrir.
CREATE OR REPLACE FUNCTION contabilidad.fn_conciliacion_turno(p_cuenta bigint)
RETURNS void LANGUAGE sql SET search_path = pg_catalog AS $fn$
  SELECT pg_advisory_xact_lock(hashtextextended(format('cpa.banco:%s', p_cuenta), 0))
$fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_conciliado_hasta(p_cuenta bigint)
RETURNS date LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT MAX(hasta) FROM contabilidad.conciliacion_cierre WHERE id_cuenta_bancaria = p_cuenta AND estado = 'CERRADA'
$fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_sin_conciliar(p_cuenta bigint, p_fecha date)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_hasta date := contabilidad.fn_conciliado_hasta(p_cuenta);
BEGIN
  IF p_fecha <= v_hasta THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_conciliacion_cerrada',
      MESSAGE = format('La conciliación del banco está cerrada hasta el %s. Dirección tiene que reabrir ese mes.', to_char(v_hasta, 'DD/MM/YYYY'));
  END IF;
END $fn$;

-- ── Cuentas ──────────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION contabilidad.fn_cuenta_bancaria_cambia()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_conciliacion_rastro', MESSAGE = 'Una cuenta bancaria no se borra: se desactiva.';
  END IF;
  IF (NEW.desde, NEW.saldo_inicial) IS DISTINCT FROM (OLD.desde, OLD.saldo_inicial)
     AND contabilidad.fn_conciliado_hasta(OLD.id_cuenta_bancaria) IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_conciliacion_cerrada',
      MESSAGE = 'El saldo de partida ya no se cambia: hay meses conciliados. Dirección tiene que reabrirlos.';
  END IF;
  NEW.version_fila := OLD.version_fila + 1;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_cuenta_bancaria_cambia BEFORE UPDATE OR DELETE ON contabilidad.cuenta_bancaria
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_cuenta_bancaria_cambia();

CREATE OR REPLACE FUNCTION contabilidad.fn_cuenta_del_banco()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_fila contabilidad.cuenta_bancaria_libro := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  v_hasta date := contabilidad.fn_conciliado_hasta(v_fila.id_cuenta_bancaria);
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.id_cuenta, NEW.id_cuenta_bancaria) = (OLD.id_cuenta, OLD.id_cuenta_bancaria) THEN RETURN NEW; END IF;
  IF TG_OP <> 'DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM contabilidad.cuenta c JOIN contabilidad.grupo_cuenta g USING (id_grupo_cuenta)
                    WHERE c.id_cuenta = NEW.id_cuenta AND g.sub_tipo = 'ACTIVO') THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_cuenta_del_banco', COLUMN = 'cuentas',
        MESSAGE = 'Solo se concilian cuentas de activo: bancos y cobros por QR.';
    ELSIF EXISTS (SELECT 1 FROM contabilidad.configuracion_cuenta_operativa
                   WHERE codigo = 'CANAL_COBRO_EFECTIVO' AND id_cuenta = NEW.id_cuenta) THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_cuenta_del_banco', COLUMN = 'cuentas',
        MESSAGE = 'El efectivo no se compara con el banco: se cuenta en el cierre de caja.';
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM contabilidad.transaccion_movimiento_cuenta m
               JOIN contabilidad.transaccion t ON t.id_transaccion = m.id_transaccion
              WHERE m.id_cuenta = v_fila.id_cuenta AND (t.fecha_transaccion <= v_hasta OR (TG_OP <> 'INSERT' AND EXISTS (
                    SELECT 1 FROM contabilidad.conciliacion_item i WHERE i.id_movimiento = m.id_movimiento AND i.vigente)))) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cuenta_del_banco_en_uso', COLUMN = 'cuentas',
      MESSAGE = 'Esa cuenta tiene movimientos ya conciliados. Deshazlos o pide a dirección que reabra el mes.';
  END IF;
  RETURN v_fila;
END $fn$;
CREATE OR REPLACE TRIGGER trg_cuenta_del_banco BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.cuenta_bancaria_libro
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_cuenta_del_banco();

CREATE OR REPLACE FUNCTION contabilidad.fn_partida_inicial_cambia()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_fila contabilidad.conciliacion_partida_inicial := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
BEGIN
  IF contabilidad.fn_conciliado_hasta(v_fila.id_cuenta_bancaria) IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_conciliacion_cerrada',
      MESSAGE = 'Las partidas de partida ya no se cambian: hay meses conciliados.';
  ELSIF EXISTS (SELECT 1 FROM contabilidad.conciliacion_item WHERE id_movimiento = v_fila.id_movimiento AND vigente) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cuenta_del_banco_en_uso',
      MESSAGE = 'Ese movimiento ya está conciliado. Deshaz primero su emparejamiento.';
  END IF;
  RETURN v_fila;
END $fn$;
CREATE OR REPLACE TRIGGER trg_partida_inicial_cambia BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.conciliacion_partida_inicial
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_partida_inicial_cambia();

-- ── Extractos ────────────────────────────────────────────────────────────────────────────

-- Lo que dijo el banco no se edita: un extracto equivocado se anula entero.
CREATE OR REPLACE FUNCTION contabilidad.fn_proteger_extracto()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  c_cambia constant text[] := CASE TG_TABLE_NAME WHEN 'extracto_bancario'
    THEN ARRAY['estado', 'anulado_por', 'anulado_en', 'motivo_anulacion'] ELSE ARRAY['vigente'] END;
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM contabilidad.fn_exigir_sin_conciliar(NEW.id_cuenta_bancaria, NEW.fecha);
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - c_cambia) = (to_jsonb(OLD) - c_cambia)
     AND COALESCE(to_jsonb(OLD)->>'estado', 'VIGENTE') = 'VIGENTE' AND COALESCE((to_jsonb(OLD)->>'vigente')::boolean, true) THEN
    IF TG_TABLE_NAME = 'movimiento_banco' THEN
      PERFORM contabilidad.fn_exigir_sin_conciliar(OLD.id_cuenta_bancaria, OLD.fecha);
      IF EXISTS (SELECT 1 FROM contabilidad.conciliacion_item WHERE id_movimiento_banco = OLD.id_movimiento_banco AND vigente) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_extracto_en_uso',
          MESSAGE = 'Este extracto tiene movimientos ya conciliados. Deshaz primero esos emparejamientos.';
      END IF;
    ELSE
      PERFORM contabilidad.fn_exigir_sin_conciliar(OLD.id_cuenta_bancaria, OLD.desde);
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_conciliacion_rastro',
    MESSAGE = 'Un extracto no se edita ni se borra: se anula y se sube el correcto.';
END $fn$;
CREATE OR REPLACE TRIGGER trg_proteger_extracto BEFORE UPDATE OR DELETE ON contabilidad.extracto_bancario
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_proteger_extracto();
CREATE OR REPLACE TRIGGER trg_proteger_extracto BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.movimiento_banco
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_proteger_extracto();

-- ── Emparejamientos ──────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION contabilidad.fn_grupo_cambia()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  c_cambia constant text[] := ARRAY['vigente', 'deshecho_por', 'deshecho_en', 'motivo'];
BEGIN
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND
       (NOT OLD.vigente OR NEW.vigente OR (to_jsonb(NEW) - c_cambia) <> (to_jsonb(OLD) - c_cambia))) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_conciliacion_rastro',
      MESSAGE = 'Un emparejamiento no se edita ni se borra: se deshace y se hace otro.';
  END IF;
  -- Si todo el grupo cae en un mes cerrado, lo cambiaría. Si termina después, allí sigue en tránsito.
  PERFORM contabilidad.fn_exigir_sin_conciliar(NEW.id_cuenta_bancaria, NEW.hasta);
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_grupo_cambia BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.conciliacion_grupo
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_grupo_cambia();

CREATE OR REPLACE FUNCTION contabilidad.fn_grupo_deshecho()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  UPDATE contabilidad.conciliacion_item SET vigente = false WHERE id_grupo = NEW.id_grupo;
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_grupo_deshecho AFTER UPDATE OF vigente ON contabilidad.conciliacion_grupo
  FOR EACH ROW WHEN (OLD.vigente AND NOT NEW.vigente) EXECUTE FUNCTION contabilidad.fn_grupo_deshecho();

CREATE OR REPLACE FUNCTION contabilidad.fn_item_cambia()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v record;
BEGIN
  IF TG_OP <> 'DELETE' THEN
    SELECT g.vigente, g.confirmado_en, g.id_cuenta_bancaria INTO v FROM contabilidad.conciliacion_grupo g WHERE g.id_grupo = NEW.id_grupo;
    IF TG_OP = 'UPDATE' AND NOT v.vigente AND NOT NEW.vigente
       AND (to_jsonb(NEW) - 'vigente') = (to_jsonb(OLD) - 'vigente') THEN RETURN NEW; END IF;
    -- Un grupo nace completo: nadie le agrega movimientos después.
    IF TG_OP = 'INSERT' AND v.vigente AND NEW.vigente AND v.confirmado_en = now() THEN
      IF EXISTS (SELECT 1 FROM contabilidad.movimiento_banco m WHERE m.id_movimiento_banco = NEW.id_movimiento_banco
                    AND m.id_cuenta_bancaria = v.id_cuenta_bancaria AND m.vigente)
         OR EXISTS (SELECT 1 FROM contabilidad.v_libro_banco l WHERE l.id_movimiento = NEW.id_movimiento
                       AND l.id_cuenta_bancaria = v.id_cuenta_bancaria AND (NOT l.anterior OR l.inicial_pendiente)) THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_conciliacion_ajena',
        MESSAGE = 'Uno de los movimientos no es de esta cuenta bancaria o es anterior al primer extracto.';
    END IF;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_conciliacion_rastro',
    MESSAGE = 'Un emparejamiento no se edita ni se borra: se deshace y se hace otro.';
END $fn$;
CREATE OR REPLACE TRIGGER trg_item_cambia BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.conciliacion_item
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_item_cambia();

-- Al confirmar: los dos lados suman lo mismo y la fecha es la del último movimiento.
CREATE OR REPLACE FUNCTION contabilidad.fn_grupo_cuadra()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v record;
BEGIN
  SELECT COUNT(*) AS n, COALESCE(SUM(m.importe), 0) - COALESCE(SUM(l.debe - l.haber), 0) AS diferencia,
         GREATEST(MAX(m.fecha), MAX(t.fecha_transaccion)) AS hasta INTO v
    FROM contabilidad.conciliacion_item i
    LEFT JOIN contabilidad.movimiento_banco m ON m.id_movimiento_banco = i.id_movimiento_banco
    LEFT JOIN contabilidad.transaccion_movimiento_cuenta l ON l.id_movimiento = i.id_movimiento
    LEFT JOIN contabilidad.transaccion t ON t.id_transaccion = l.id_transaccion
   WHERE i.id_grupo = NEW.id_grupo;
  IF v.n < 2 OR v.diferencia <> 0 OR v.hasta IS DISTINCT FROM NEW.hasta THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_grupo_cuadra',
      MESSAGE = 'Lo del banco y lo del libro no suman lo mismo.';
  END IF;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_grupo_cuadra ON contabilidad.conciliacion_grupo;
CREATE CONSTRAINT TRIGGER trg_grupo_cuadra AFTER INSERT ON contabilidad.conciliacion_grupo
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_grupo_cuadra();

-- ── Cierre de un mes ─────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION contabilidad.fn_conciliacion_cierre_cambia()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  c_cambia constant text[] := ARRAY['estado', 'reabierto_por', 'reabierto_en', 'motivo_reapertura', 'hasta'];
  v_desde date;
  v_hasta date;
  v record;
BEGIN
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND
       (OLD.estado <> 'CERRADA' OR NEW.estado <> 'REABIERTA' OR (to_jsonb(NEW) - c_cambia) <> (to_jsonb(OLD) - c_cambia))) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_conciliacion_rastro',
      MESSAGE = 'Un mes conciliado no se edita ni se borra: se reabre.';
  END IF;
  PERFORM contabilidad.fn_conciliacion_turno(NEW.id_cuenta_bancaria);
  v_hasta := contabilidad.fn_conciliado_hasta(NEW.id_cuenta_bancaria);
  IF TG_OP = 'UPDATE' THEN
    IF v_hasta > OLD.hasta THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_conciliacion_en_orden',
        MESSAGE = 'Hay un mes posterior ya conciliado: primero hay que reabrir ese.';
    END IF;
    RETURN NEW;
  END IF;
  SELECT date_trunc('month', desde)::date INTO v_desde FROM contabilidad.cuenta_bancaria WHERE id_cuenta_bancaria = NEW.id_cuenta_bancaria;
  IF NEW.mes IS DISTINCT FROM COALESCE(v_hasta + 1, v_desde) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_conciliacion_en_orden',
      MESSAGE = format('Los meses se concilian en orden: ahora toca %s.', to_char(COALESCE(v_hasta + 1, v_desde), 'MM/YYYY'));
  END IF;
  SELECT * INTO v FROM contabilidad.fn_conciliacion_resumen(NEW.id_cuenta_bancaria, (NEW.mes + interval '1 month' - interval '1 day')::date);
  IF v.diferencia_inicial <> 0 OR (v.saldo_banco, v.en_transito, v.sin_registrar, v.saldo_libro)
       IS DISTINCT FROM (NEW.saldo_banco, NEW.en_transito, NEW.sin_registrar, NEW.saldo_libro) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_conciliacion_cuadra',
      MESSAGE = 'La conciliación no cuadra con los movimientos registrados. No se guardó nada.';
  ELSIF v.partidas_banco > 0 AND length(btrim(COALESCE(NEW.motivo_pendientes, ''))) < 3 THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_conciliacion_pendientes',
      MESSAGE = 'Hay movimientos del banco sin registrar en el libro: regístralos o explica por qué quedan pendientes.';
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_conciliacion_cierre_cambia BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.conciliacion_cierre
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_conciliacion_cierre_cambia();

DO $do$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cuenta_bancaria', 'extracto_bancario', 'movimiento_banco', 'conciliacion_grupo', 'conciliacion_item',
      'conciliacion_cierre'] LOOP
    EXECUTE format('CREATE OR REPLACE TRIGGER trg_impedir_vaciado BEFORE TRUNCATE ON contabilidad.%I '
      || 'FOR EACH STATEMENT EXECUTE FUNCTION contabilidad.fn_impedir_vaciado()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['cuenta_bancaria', 'cuenta_bancaria_libro', 'conciliacion_partida_inicial', 'extracto_bancario',
      'conciliacion_grupo', 'conciliacion_item', 'conciliacion_regla', 'conciliacion_aviso_visto', 'conciliacion_cierre'] LOOP
    PERFORM seguridad.fn_auditar_tabla(format('contabilidad.%I', t)::regclass);
  END LOOP;
  -- El detalle trae nombres de terceros: queda en el movimiento y no se copia a la auditoría.
  PERFORM seguridad.fn_auditar_tabla('contabilidad.movimiento_banco'::regclass, ARRAY['detalle', 'referencia']);
END $do$;
