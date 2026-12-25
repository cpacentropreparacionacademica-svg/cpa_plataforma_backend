-- 042_direccion_y_controles_contables.sql
-- Propósito:
--   1. Reabrir un periodo cerrado es solo de dirección (SUPER_ADMIN y ADMIN_GENERAL). El
--      contador cierra; no reabre lo que cerró.
--   2. Una cuenta operativa debe ser del tipo que le corresponde: un cobro no entra a una
--      cuenta de ingreso ni un sueldo se carga a un activo.
--   3. El saldo de paquete de un alumno nunca queda negativo, venga de donde venga el asiento.
--
-- Datos: solo retira permisos; no modifica configuración ni asientos. Una cuenta
-- operativa mal elegida antes de esta regla se conserva y se corrige en su pantalla.

BEGIN;

-- La API tampoco acepta este permiso por otra vía (PermissionService): aquí se retira lo que
-- ya estaba concedido, por rol o directo a una persona, y se informa.
DO $$
DECLARE
  v_roles text;
  v_personas text;
BEGIN
  WITH retirado AS (
    DELETE FROM seguridad.rol_permiso rp
     USING seguridad.rol r, seguridad.permiso p
     WHERE rp.id_rol = r.id_rol AND rp.id_permiso = p.id_permiso
       AND p.codigo IN ('CONTABILIDAD.PERIODO.REABRIR', 'CONTAB.CIERRE_PERIODO.REVERTIR')
       AND r.codigo::text NOT IN ('SUPER_ADMIN', 'ADMIN_GENERAL')
    RETURNING r.codigo::text AS codigo
  ) SELECT string_agg(DISTINCT codigo, ', ') INTO v_roles FROM retirado;
  WITH retirado AS (
    DELETE FROM seguridad.usuario_permiso up
     USING seguridad.permiso p
     WHERE up.id_permiso = p.id_permiso AND up.permitido
       AND p.codigo IN ('CONTABILIDAD.PERIODO.REABRIR', 'CONTAB.CIERRE_PERIODO.REVERTIR')
    RETURNING up.id_persona
  ) SELECT string_agg(DISTINCT id_persona::text, ', ') INTO v_personas FROM retirado;
  IF v_roles IS NOT NULL OR v_personas IS NOT NULL THEN
    RAISE WARNING 'Reabrir periodos es solo de dirección. Se retiró el permiso a los roles [%] y a las personas con id [%].',
      COALESCE(v_roles, 'ninguno'), COALESCE(v_personas, 'ninguna');
  END IF;
END $$;

CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_tipo_cuenta_operativa()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad' AS $fn$
DECLARE
  v_esperado text := CASE
    WHEN NEW.codigo LIKE 'INGRESO\_%' THEN 'INGRESO'
    WHEN NEW.codigo LIKE 'GASTO\_%' OR NEW.codigo LIKE 'COSTO\_%' THEN 'GASTO'
    WHEN NEW.codigo LIKE 'CANAL\_%' OR NEW.codigo LIKE 'EXISTENCIAS\_%' THEN 'ACTIVO'
  END;
  v_codigo text;
  v_tipo text;
BEGIN
  IF v_esperado IS NULL THEN RETURN NEW; END IF;
  SELECT c.codigo, g.sub_tipo INTO v_codigo, v_tipo
    FROM contabilidad.cuenta c JOIN contabilidad.grupo_cuenta g ON g.id_grupo_cuenta = c.id_grupo_cuenta
   WHERE c.id_cuenta = NEW.id_cuenta;
  IF v_tipo IS DISTINCT FROM v_esperado AND v_tipo IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_cuenta_operativa_tipo', COLUMN = 'id_cuenta',
      MESSAGE = format('La cuenta %s es de tipo %s y «%s» necesita una de tipo %s.', v_codigo, v_tipo, NEW.nombre, v_esperado);
  END IF;
  RETURN NEW;
END $fn$;

DROP TRIGGER IF EXISTS trg_cuenta_operativa_tipo_alta ON contabilidad.configuracion_cuenta_operativa;
CREATE TRIGGER trg_cuenta_operativa_tipo_alta BEFORE INSERT ON contabilidad.configuracion_cuenta_operativa
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_exigir_tipo_cuenta_operativa();
DROP TRIGGER IF EXISTS trg_cuenta_operativa_tipo ON contabilidad.configuracion_cuenta_operativa;
CREATE TRIGGER trg_cuenta_operativa_tipo BEFORE UPDATE ON contabilidad.configuracion_cuenta_operativa
  FOR EACH ROW WHEN (NEW.id_cuenta IS DISTINCT FROM OLD.id_cuenta OR NEW.codigo IS DISTINCT FROM OLD.codigo)
  EXECUTE FUNCTION contabilidad.fn_exigir_tipo_cuenta_operativa();

-- Al confirmar, y no línea a línea: un asiento puede cargar y abonar la misma cuenta.
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_saldo_paquete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad' AS $fn$
DECLARE
  v_alumno bigint;
  v_saldo numeric;
BEGIN
  SELECT a.id_persona_estudiante INTO v_alumno FROM contabilidad.cuenta_asignacion a
   WHERE a.id_cuenta = NEW.id_cuenta AND a.entidad_tipo = 'ESTUDIANTE_PAQUETE_DIFERIDO' LIMIT 1;
  IF v_alumno IS NULL THEN RETURN NULL; END IF;
  -- La misma clave que usa la API (3702, alumno).
  PERFORM pg_advisory_xact_lock(3702, v_alumno::int);
  SELECT COALESCE(SUM(m.haber - m.debe), 0) INTO v_saldo
    FROM contabilidad.v_movimiento_contable m WHERE m.id_cuenta = NEW.id_cuenta;
  IF v_saldo < 0 THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_saldo_paquete',
      MESSAGE = format('El alumno ya usó parte de ese paquete: el asiento dejaría su saldo en Bs %s. '
        || 'Anula primero las clases cobradas con el paquete.', v_saldo);
  END IF;
  RETURN NULL;
END $fn$;

DROP TRIGGER IF EXISTS trg_saldo_paquete ON contabilidad.transaccion_movimiento_cuenta;
CREATE CONSTRAINT TRIGGER trg_saldo_paquete AFTER INSERT ON contabilidad.transaccion_movimiento_cuenta
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.debe > 0)
  EXECUTE FUNCTION contabilidad.fn_exigir_saldo_paquete();

-- Una base recién restaurada no tiene estadísticas, y sin ellas el cierre de un mes con
-- miles de asientos supera el tiempo permitido.
ANALYZE contabilidad.transaccion, contabilidad.transaccion_movimiento_cuenta, contabilidad.cuenta_asignacion,
        contabilidad.transaccion_venta, inventario.movimiento_detalle;

COMMIT;
