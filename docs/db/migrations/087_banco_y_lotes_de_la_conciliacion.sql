-- 087_banco_y_lotes_de_la_conciliacion.sql
-- Propósito:
--   1. Una cuenta bancaria solo reúne cuentas donde el dinero está en un banco o en una billetera:
--      ni cajas ni otros activos.
--   2. Lo que se confirma en un solo paso se encuentra rápido, para poder deshacerlo junto.
--   3. Después de guardar un extracto se actualizan las estadísticas de lo que se compara. Sin ellas,
--      tras una carga grande la base elige recorrer todo contra todo.
--
-- No modifica datos. Idempotente.

-- «Caja de ahorro» es una cuenta de banco; «Caja chica», no.
CREATE OR REPLACE FUNCTION contabilidad.fn_es_cuenta_de_banco(p_cuenta bigint)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM contabilidad.cuenta c
     WHERE c.id_cuenta = p_cuenta AND c.codigo LIKE '1.1.01.%'
       AND (c.nombre_cuenta !~* '^\s*caja' OR c.nombre_cuenta ~* 'ahorro|banco')
       AND NOT EXISTS (SELECT 1 FROM contabilidad.configuracion_cuenta_operativa o
                        WHERE o.id_cuenta = c.id_cuenta AND o.codigo = 'CANAL_COBRO_EFECTIVO'))
$fn$;
COMMENT ON FUNCTION contabilidad.fn_es_cuenta_de_banco(bigint) IS 'Disponible en banco, QR, tarjeta o billetera. El efectivo se cuenta en el cierre de caja.';

CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_cuenta_de_banco()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  IF NOT contabilidad.fn_es_cuenta_de_banco(NEW.id_cuenta) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_cuenta_del_banco', COLUMN = 'cuentas',
      MESSAGE = 'Solo se concilian cuentas de banco, de cobros por QR o de billeteras: ni cajas ni otros activos.';
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_cuenta_del_banco_es_banco BEFORE INSERT OR UPDATE OF id_cuenta ON contabilidad.cuenta_bancaria_libro
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_exigir_cuenta_de_banco();

-- Lo confirmado en un paso comparte cuenta, persona y momento.
CREATE INDEX IF NOT EXISTS ix_conciliacion_grupo_lote
  ON contabilidad.conciliacion_grupo (id_cuenta_bancaria, confirmado_en, confirmado_por) WHERE vigente;

-- Con los permisos de la dueña de las tablas: quien usa la API no lo es. Si otra ya lo está haciendo, se salta.
CREATE OR REPLACE FUNCTION contabilidad.fn_conciliacion_estadisticas()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  ANALYZE (SKIP_LOCKED) contabilidad.transaccion, contabilidad.transaccion_movimiento_cuenta, contabilidad.movimiento_banco,
    contabilidad.conciliacion_grupo, contabilidad.conciliacion_item;
END $fn$;
