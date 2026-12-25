-- 037_libros_y_cierre_de_periodo.sql
-- Propósito:
--   1. Los libros muestran TODO lo contabilizado, aunque la cuenta o su grupo se
--      desactiven después.
--   2. No se asienta en cuentas o grupos inactivos (salvo al revertir).
--   3. Un grupo con movimientos no cambia de clasificación ni se desactiva.
--   4. La cabecera de un asiento contabilizado es inmutable, incluido su estado.
--   5. Cierre de periodo sin carrera: quien asienta toma un bloqueo compartido del mes
--      y quien cierra uno exclusivo. El cierre espera a los asientos en curso y los
--      asientos posteriores ven el periodo ya cerrado.
--   6. Las transiciones de estado del periodo se validan en la base.
--   7. A un asiento ya registrado no se le agregan líneas, ni se vacían las tablas del libro.
--
-- Datos: solo cambia reglas y vistas; no modifica filas.

BEGIN;

-- Las reglas de este archivo y de los siguientes preguntan «¿este asiento tiene líneas?» y
-- «¿fue revertido?» en cada operación. Los índices que había son parciales con otra
-- condición y no servían para eso: cada pregunta recorría el libro entero.
CREATE INDEX IF NOT EXISTS ix_movimiento_cuenta_transaccion
  ON contabilidad.transaccion_movimiento_cuenta (id_transaccion);
CREATE INDEX IF NOT EXISTS ix_transaccion_revertida
  ON contabilidad.transaccion (id_transaccion_revertida) WHERE id_transaccion_revertida IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_cuenta_asignacion_cuenta ON contabilidad.cuenta_asignacion (id_cuenta);

-- ---------------------------------------------------------------------------
-- 1. Vista de movimientos sin filtrar por el estado del catálogo
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW contabilidad.v_movimiento_contable AS
SELECT asiento.id_transaccion,
       movimiento.id_movimiento,
       asiento.fecha_transaccion,
       date_trunc('month', asiento.fecha_transaccion::timestamptz)::date AS periodo_inicio,
       (date_trunc('month', asiento.fecha_transaccion::timestamptz)::date + interval '1 mon' - interval '1 day')::date AS periodo_fin,
       EXTRACT(year FROM asiento.fecha_transaccion)::integer AS anio,
       EXTRACT(month FROM asiento.fecha_transaccion)::integer AS mes,
       asiento.tipo_transaccion::text AS tipo_transaccion,
       asiento.sub_tipo_transaccion,
       asiento.glosa,
       asiento.id_transaccion_revertida,
       (asiento.id_transaccion_revertida IS NOT NULL) AS es_reversion,
       cuenta.id_cuenta,
       cuenta.codigo AS codigo_cuenta,
       cuenta.nombre_cuenta,
       grupo.id_grupo_cuenta,
       grupo.codigo AS codigo_grupo_cuenta,
       grupo.nombre AS nombre_grupo_cuenta,
       grupo.tipo AS tipo_reporte,
       grupo.sub_tipo,
       grupo.sub_grupo,
       grupo.orden_reporte,
       movimiento.debe,
       movimiento.haber,
       (movimiento.debe - movimiento.haber) AS saldo_deudor,
       CASE WHEN grupo.sub_tipo IN ('PASIVO', 'PATRIMONIO', 'INGRESO')
            THEN movimiento.haber - movimiento.debe
            ELSE movimiento.debe - movimiento.haber
       END AS saldo_natural,
       CASE WHEN grupo.sub_tipo IN ('ACTIVO', 'GASTO') THEN 'DEUDOR'::text
            WHEN grupo.sub_tipo IN ('PASIVO', 'PATRIMONIO', 'INGRESO') THEN 'ACREEDOR'::text
            ELSE 'SIN_CLASIFICAR'::text
       END AS naturaleza_saldo,
       asiento.id_sucursal,
       asiento.id_centro_costo_mapa,
       asiento.id_cliente,
       asiento.id_usuario_creador,
       asiento.fecha_registro,
       (lower(COALESCE(cuenta.estado_registro, 'activo')) = 'activo') AS cuenta_activa,
       (lower(COALESCE(grupo.estado_registro, 'activo')) = 'activo') AS grupo_activo
  FROM contabilidad.transaccion asiento
  JOIN contabilidad.transaccion_movimiento_cuenta movimiento ON movimiento.id_transaccion = asiento.id_transaccion
  JOIN contabilidad.cuenta cuenta ON cuenta.id_cuenta = movimiento.id_cuenta
  JOIN contabilidad.grupo_cuenta grupo ON grupo.id_grupo_cuenta = cuenta.id_grupo_cuenta
 WHERE lower(COALESCE(asiento.estado_registro, 'activo')) = 'activo'
   AND lower(COALESCE(movimiento.estado_registro, 'activo')) = 'activo';

-- ---------------------------------------------------------------------------
-- 2. No asentar en cuentas o grupos inactivos
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_cuenta_activa()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad' AS $fn$
DECLARE
  v_codigo text;
  v_cuenta_activa boolean;
  v_grupo_activo boolean;
BEGIN
  -- FOR SHARE: la cuenta y el grupo no pueden desactivarse mientras este asiento está
  -- en curso.
  SELECT c.codigo,
         lower(COALESCE(c.estado_registro, 'activo')) = 'activo',
         lower(COALESCE(g.estado_registro, 'activo')) = 'activo'
    INTO v_codigo, v_cuenta_activa, v_grupo_activo
    FROM contabilidad.cuenta c
    JOIN contabilidad.grupo_cuenta g ON g.id_grupo_cuenta = c.id_grupo_cuenta
   WHERE c.id_cuenta = NEW.id_cuenta
     FOR SHARE;

  IF NOT FOUND OR (v_cuenta_activa AND v_grupo_activo) THEN
    RETURN NEW; -- Si no existe, responde la clave foránea.
  END IF;

  -- Una reversión devuelve el saldo a donde estaba, aunque la cuenta ya no se use.
  IF EXISTS (SELECT 1 FROM contabilidad.transaccion t
              WHERE t.id_transaccion = NEW.id_transaccion AND t.id_transaccion_revertida IS NOT NULL) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION USING
    ERRCODE = '23514', CONSTRAINT = 'ck_movimiento_cuenta_activa', COLUMN = 'id_cuenta',
    MESSAGE = format('La cuenta %s está inactiva%s y no admite asientos.', v_codigo,
                     CASE WHEN v_cuenta_activa THEN ' porque su grupo está inactivo' ELSE '' END);
END $fn$;

DROP TRIGGER IF EXISTS trg_movimiento_cuenta_activa ON contabilidad.transaccion_movimiento_cuenta;
CREATE TRIGGER trg_movimiento_cuenta_activa
  BEFORE INSERT ON contabilidad.transaccion_movimiento_cuenta
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_exigir_cuenta_activa();

-- ---------------------------------------------------------------------------
-- 3. Grupos con movimientos
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION contabilidad.fn_proteger_grupo_con_movimientos()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad' AS $fn$
DECLARE
  v_cambio text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_cambio := 'eliminarse';
  ELSIF NEW.tipo IS DISTINCT FROM OLD.tipo
     OR NEW.sub_tipo IS DISTINCT FROM OLD.sub_tipo
     OR NEW.sub_grupo IS DISTINCT FROM OLD.sub_grupo THEN
    v_cambio := 'cambiar de clasificación';
  ELSIF NEW.id_parent IS DISTINCT FROM OLD.id_parent THEN
    v_cambio := 'cambiar de grupo superior';
  ELSIF NEW.codigo IS DISTINCT FROM OLD.codigo THEN
    v_cambio := 'cambiar de código';
  ELSIF lower(COALESCE(NEW.estado_registro, 'activo')) <> lower(COALESCE(OLD.estado_registro, 'activo'))
    AND lower(COALESCE(NEW.estado_registro, 'activo')) <> 'activo' THEN
    v_cambio := 'desactivarse';
  ELSE
    RETURN NEW;
  END IF;

  IF EXISTS (
    WITH RECURSIVE rama AS (
      SELECT OLD.id_grupo_cuenta AS id
      UNION
      SELECT g.id_grupo_cuenta FROM contabilidad.grupo_cuenta g JOIN rama r ON g.id_parent = r.id
    )
    SELECT 1
      FROM rama r
      JOIN contabilidad.cuenta c ON c.id_grupo_cuenta = r.id
      JOIN contabilidad.transaccion_movimiento_cuenta m ON m.id_cuenta = c.id_cuenta
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = format('El grupo %s tiene cuentas con movimientos contabilizados y no puede %s: '
        || 'alteraría estados financieros ya emitidos.', OLD.codigo, v_cambio);
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $fn$;

DROP TRIGGER IF EXISTS trg_proteger_grupo_con_movimientos ON contabilidad.grupo_cuenta;
CREATE TRIGGER trg_proteger_grupo_con_movimientos
  BEFORE UPDATE OR DELETE ON contabilidad.grupo_cuenta
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_proteger_grupo_con_movimientos();

-- ---------------------------------------------------------------------------
-- 4. Cabecera inmutable, incluido estado_registro
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION contabilidad.fn_proteger_cabecera_asiento()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad' AS $fn$
DECLARE
  c_auditoria constant text[] := ARRAY['fecha_modificacion', 'id_usuario_modificacion', 'version_registro'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '55000',
      MESSAGE = 'Los asientos contables no se eliminan; deben corregirse mediante asiento reverso.';
  END IF;

  IF (to_jsonb(NEW) - c_auditoria) IS DISTINCT FROM (to_jsonb(OLD) - c_auditoria)
     AND EXISTS (SELECT 1 FROM contabilidad.transaccion_movimiento_cuenta m
                  WHERE m.id_transaccion = OLD.id_transaccion) THEN
    RAISE EXCEPTION USING ERRCODE = '55000',
      MESSAGE = 'No se permite alterar un asiento contabilizado, ni siquiera su estado; use reversión.';
  END IF;
  RETURN NEW;
END $fn$;

-- ---------------------------------------------------------------------------
-- 5. Bloqueo de periodo
-- ---------------------------------------------------------------------------
-- Con periodos antiguos solapados manda el más restrictivo: antes respondía uno cualquiera.
CREATE OR REPLACE FUNCTION contabilidad.fn_periodo_estado_en(fecha_contable date)
RETURNS varchar LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad' AS $fn$
  SELECT p.estado
    FROM contabilidad.periodo_contable p
   WHERE fecha_contable BETWEEN p.fecha_inicio AND p.fecha_fin
     AND lower(COALESCE(p.estado_registro, 'activo')) = 'activo'
   ORDER BY CASE p.estado WHEN 'CERRADO' THEN 0 WHEN 'EN_CIERRE' THEN 1 ELSE 2 END, p.id_periodo
   LIMIT 1;
$fn$;

-- El solape se revisa al fijar fechas, no al cerrar: dos periodos viejos solapados deben
-- poder cerrarse.
DROP TRIGGER IF EXISTS trg_periodo_contable_sin_solape ON contabilidad.periodo_contable;
CREATE TRIGGER trg_periodo_contable_sin_solape
  BEFORE INSERT OR UPDATE OF fecha_inicio, fecha_fin, estado_registro ON contabilidad.periodo_contable
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_periodo_contable_sin_solape();

-- Clave de bloqueo: (3701, año*100+mes). 3701 identifica «periodo contable».
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_periodo_abierto(p_fecha date)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad' AS $fn$
DECLARE
  v_estado text;
BEGIN
  IF p_fecha IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock_shared(3701, (EXTRACT(year FROM p_fecha) * 100 + EXTRACT(month FROM p_fecha))::int);
  -- La consulta va DESPUÉS del bloqueo: así ve un cierre confirmado mientras esperaba.
  v_estado := contabilidad.fn_periodo_estado_en(p_fecha);
  IF v_estado IN ('CERRADO', 'EN_CIERRE') THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000', CONSTRAINT = 'ck_periodo_abierto',
      MESSAGE = format('El periodo contable del %s está en estado %s y no admite movimientos. '
        || 'Registra el asiento en un periodo abierto o pide a dirección que lo reabra.', p_fecha, v_estado);
  END IF;
END $fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_bloquear_periodo_cerrado()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad' AS $fn$
DECLARE
  v_fecha date;
BEGIN
  IF TG_TABLE_NAME = 'transaccion' THEN
    IF TG_OP = 'UPDATE' AND OLD.fecha_transaccion IS DISTINCT FROM NEW.fecha_transaccion THEN
      PERFORM contabilidad.fn_exigir_periodo_abierto(OLD.fecha_transaccion);
    END IF;
    PERFORM contabilidad.fn_exigir_periodo_abierto(NEW.fecha_transaccion);
  ELSE
    SELECT t.fecha_transaccion INTO v_fecha
      FROM contabilidad.transaccion t WHERE t.id_transaccion = NEW.id_transaccion;
    PERFORM contabilidad.fn_exigir_periodo_abierto(v_fecha);
  END IF;
  RETURN NEW;
END $fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_periodo_contable_transicion()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad' AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.estado <> 'ABIERTO' THEN
      RAISE EXCEPTION USING ERRCODE = '55000',
        MESSAGE = format('El periodo %s ya pasó por un cierre y no puede eliminarse.', OLD.codigo);
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.estado IN ('CERRADO', 'EN_CIERRE') AND (
         NEW.fecha_inicio IS DISTINCT FROM OLD.fecha_inicio OR NEW.fecha_fin IS DISTINCT FROM OLD.fecha_fin
      OR NEW.anio IS DISTINCT FROM OLD.anio OR NEW.mes IS DISTINCT FROM OLD.mes
      OR NEW.codigo IS DISTINCT FROM OLD.codigo
      OR NEW.estado_registro IS DISTINCT FROM OLD.estado_registro) THEN
      RAISE EXCEPTION USING ERRCODE = '55000',
        MESSAGE = format('El periodo %s está cerrado y no puede modificarse; primero debe reabrirse.', OLD.codigo);
    END IF;
    IF NEW.estado IS DISTINCT FROM OLD.estado AND NOT (
         (OLD.estado IN ('ABIERTO', 'REABIERTO') AND NEW.estado IN ('EN_CIERRE', 'CERRADO'))
      OR (OLD.estado = 'EN_CIERRE' AND NEW.estado IN ('CERRADO', 'ABIERTO', 'REABIERTO'))
      OR (OLD.estado = 'CERRADO' AND NEW.estado = 'REABIERTO')) THEN
      RAISE EXCEPTION USING ERRCODE = '55000',
        MESSAGE = format('El periodo %s no puede pasar de %s a %s.', OLD.codigo, OLD.estado, NEW.estado);
    END IF;
  END IF;

  IF NEW.estado IN ('EN_CIERRE', 'CERRADO') AND (TG_OP = 'INSERT' OR NEW.estado IS DISTINCT FROM OLD.estado) THEN
    -- Espera a que confirmen o fallen los asientos en curso de esos meses.
    PERFORM pg_advisory_xact_lock(3701, (EXTRACT(year FROM m) * 100 + EXTRACT(month FROM m))::int)
       FROM generate_series(date_trunc('month', NEW.fecha_inicio::timestamp), NEW.fecha_fin::timestamp, interval '1 month') AS m;
  END IF;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS trg_periodo_contable_transicion ON contabilidad.periodo_contable;
CREATE TRIGGER trg_periodo_contable_transicion
  BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.periodo_contable
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_periodo_contable_transicion();

-- ---------------------------------------------------------------------------
-- 7. Un asiento registrado está completo
-- ---------------------------------------------------------------------------
-- Las líneas de un asiento nacen en la misma transacción, así que comparten now(). Si ya hay
-- alguna con otra marca, el asiento se registró antes y lo nuevo lo estaría alterando.
CREATE OR REPLACE FUNCTION contabilidad.fn_impedir_agregar_a_contabilizado()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad' AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.id_transaccion IS NOT DISTINCT FROM OLD.id_transaccion THEN RETURN NEW; END IF;
  -- La devolución de inventario puede completar una reversión antigua; está ligada a su origen.
  IF to_jsonb(NEW) ->> 'id_movimiento_origen' IS NOT NULL THEN RETURN NEW; END IF;
  IF EXISTS (SELECT 1 FROM contabilidad.transaccion_movimiento_cuenta m
              WHERE m.id_transaccion = NEW.id_transaccion AND m.fecha_registro IS DISTINCT FROM now()) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
      MESSAGE = format('El asiento %s ya está contabilizado y no admite más líneas. '
        || 'Reviértelo y registra uno nuevo.', NEW.id_transaccion);
  END IF;
  RETURN NEW;
END $fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_impedir_vaciado()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
    MESSAGE = format('La tabla %s.%s guarda documentos contabilizados y no se vacía.', TG_TABLE_SCHEMA, TG_TABLE_NAME);
END $fn$;

DO $$
DECLARE
  v_tabla text;
BEGIN
  FOREACH v_tabla IN ARRAY ARRAY['contabilidad.transaccion_movimiento_cuenta', 'contabilidad.transaccion_venta',
    'contabilidad.transaccion_detalle_venta', 'contabilidad.transaccion_detalle_costo',
    'contabilidad.venta_clase_registro', 'inventario.movimiento_detalle'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_asiento_completo ON %s', v_tabla);
    EXECUTE format('CREATE TRIGGER trg_asiento_completo BEFORE INSERT OR UPDATE OF id_transaccion ON %s
      FOR EACH ROW WHEN (NEW.id_transaccion IS NOT NULL)
      EXECUTE FUNCTION contabilidad.fn_impedir_agregar_a_contabilizado()', v_tabla);
  END LOOP;
  FOREACH v_tabla IN ARRAY ARRAY['contabilidad.transaccion', 'contabilidad.transaccion_movimiento_cuenta',
    'contabilidad.transaccion_venta', 'contabilidad.transaccion_detalle_venta', 'contabilidad.transaccion_detalle_costo',
    'contabilidad.venta_clase_registro', 'contabilidad.periodo_contable', 'inventario.movimiento_detalle',
    'administracion.empleado_registro_pago'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_impedir_vaciado ON %s', v_tabla);
    EXECUTE format('CREATE TRIGGER trg_impedir_vaciado BEFORE TRUNCATE ON %s
      FOR EACH STATEMENT EXECUTE FUNCTION contabilidad.fn_impedir_vaciado()', v_tabla);
  END LOOP;
END $$;

COMMIT;
