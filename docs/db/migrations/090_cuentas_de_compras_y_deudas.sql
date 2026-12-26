-- 090_cuentas_de_compras_y_deudas.sql
-- Propósito:
--   Qué cuentas usan las compras, las deudas del centro y las correcciones de existencias. Son
--   cuentas operativas: el contador las cambia en su pantalla y puede agregar tipos de gasto o de
--   equipo con otro código `GASTO_COMPRA_…` o `ACTIVO_COMPRA_…`; aparecen solos en el formulario.
--   `por_confirmar` marca las que se eligieron aquí y el contador todavía no revisó.
--
-- Reglas:
--   * El capital de un préstamo baja en la cuenta de amortización, como ya lo hace el balance de
--     apertura. Si el contador prefiere una sola cuenta, pone la misma en las dos.
--   * El sistema no calcula ni supone impuestos: contabiliza lo que se pagó.
--
-- Datos: solo agrega configuración que no exista. Una cuenta que falte en el plan se omite y el
-- registro pide configurarla. No depende de las migraciones 060-089. Repetible.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.configuracion_cuenta_operativa'], 'ACCESS EXCLUSIVE');

ALTER TABLE contabilidad.configuracion_cuenta_operativa ADD COLUMN IF NOT EXISTS por_confirmar boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN contabilidad.configuracion_cuenta_operativa.por_confirmar IS 'Valor inicial que el contador todavía no revisó.';

-- La 042 ya exige el tipo de los demás prefijos.
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_tipo_cuenta_de_compras()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_esperado text := split_part(NEW.codigo, '_', 1);
  v_codigo text;
  v_tipo text;
BEGIN
  SELECT c.codigo, g.sub_tipo INTO v_codigo, v_tipo
    FROM contabilidad.cuenta c JOIN contabilidad.grupo_cuenta g ON g.id_grupo_cuenta = c.id_grupo_cuenta
   WHERE c.id_cuenta = NEW.id_cuenta;
  IF v_tipo IS NOT NULL AND v_tipo <> v_esperado THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_cuenta_operativa_tipo', COLUMN = 'id_cuenta',
      MESSAGE = format('La cuenta %s es de tipo %s y «%s» necesita una de tipo %s.', v_codigo, v_tipo, NEW.nombre, v_esperado);
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_cuenta_de_compras_tipo BEFORE INSERT OR UPDATE OF id_cuenta, codigo
  ON contabilidad.configuracion_cuenta_operativa
  FOR EACH ROW WHEN (NEW.codigo LIKE 'PASIVO\_%' OR NEW.codigo LIKE 'ACTIVO\_%')
  EXECUTE FUNCTION contabilidad.fn_exigir_tipo_cuenta_de_compras();

-- Quien cambia la cuenta ya la revisó.
CREATE OR REPLACE FUNCTION contabilidad.fn_cuenta_operativa_revisada()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  NEW.por_confirmar := false;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_cuenta_operativa_revisada BEFORE UPDATE OF id_cuenta
  ON contabilidad.configuracion_cuenta_operativa
  FOR EACH ROW WHEN (OLD.por_confirmar AND NEW.id_cuenta IS DISTINCT FROM OLD.id_cuenta)
  EXECUTE FUNCTION contabilidad.fn_cuenta_operativa_revisada();

INSERT INTO contabilidad.configuracion_cuenta_operativa (codigo, nombre, descripcion, id_cuenta, es_obligatoria, por_confirmar)
SELECT v.codigo, v.nombre, v.descripcion, c.id_cuenta, v.obligatoria, true
  FROM (VALUES
    ('PASIVO_PROVEEDORES', 'Lo que se debe a proveedores', 'Compras que quedan por pagar y sus pagos.', '2.1.02.001', true),
    ('PASIVO_PRESTAMOS', 'Préstamos recibidos', 'Lo que se recibe en préstamo.', '2.2.01.001', true),
    ('PASIVO_PRESTAMOS_AMORTIZACION', 'Capital pagado de los préstamos', 'La parte de cada cuota que baja el préstamo.', '2.2.01.002', true),
    ('GASTO_INTERESES_DEUDA', 'Intereses de las deudas', 'La parte de cada cuota que es interés.', '5.5.001', true),
    ('GASTO_CARGOS_DEUDA', 'Seguros y otros cargos de las deudas', 'Seguro y recargos pagados con una cuota.', '5.6.002', true),
    ('GASTO_DIFERENCIA_EXISTENCIAS', 'Faltante al contar existencias', 'Costo de lo que falta al contar.', '5.6.002', true),
    ('INGRESO_DIFERENCIA_EXISTENCIAS', 'Sobrante al contar existencias', 'Costo de lo que sobra al contar.', '4.2.02.001', true),
    ('GASTO_COMPRA_ESCRITORIO', 'Material de escritorio', 'Compra para usar.', '5.3.001', false),
    ('GASTO_COMPRA_FOTOCOPIAS', 'Fotocopias e impresiones', 'Compra para usar.', '5.3.002', false),
    ('GASTO_COMPRA_LIMPIEZA', 'Limpieza', 'Compra para usar.', '5.3.003', false),
    ('GASTO_COMPRA_REFRIGERIO', 'Té y refrigerio', 'Compra para usar.', '5.3.004', false),
    ('GASTO_COMPRA_ELECTRICO', 'Material eléctrico', 'Compra para usar.', '5.3.008', false),
    ('GASTO_COMPRA_MANTENIMIENTO', 'Mantenimiento y reparaciones', 'Compra para usar.', '5.3.009', false),
    ('GASTO_COMPRA_VARIOS', 'Otros gastos', 'Compra para usar que no entra en los demás tipos.', '5.6.002', false),
    ('ACTIVO_COMPRA_MESAS', 'Mesas', 'Mobiliario o equipo.', '1.2.01.002', false),
    ('ACTIVO_COMPRA_SILLAS', 'Sillas', 'Mobiliario o equipo.', '1.2.01.003', false),
    ('ACTIVO_COMPRA_PIZARRAS', 'Pizarras', 'Mobiliario o equipo.', '1.2.01.004', false),
    ('ACTIVO_COMPRA_ESTANTES', 'Estantes', 'Mobiliario o equipo.', '1.2.01.005', false),
    ('ACTIVO_COMPRA_PUERTAS', 'Puertas y mamparas', 'Mobiliario o equipo.', '1.2.01.006', false),
    ('ACTIVO_COMPRA_AIRES', 'Aires acondicionados', 'Mobiliario o equipo.', '1.2.01.007', false),
    ('ACTIVO_COMPRA_BEBEDERO', 'Bebedero', 'Mobiliario o equipo.', '1.2.01.008', false),
    ('ACTIVO_COMPRA_OFICINA', 'Tablets y equipo de oficina', 'Mobiliario o equipo.', '1.2.01.009', false),
    ('ACTIVO_COMPRA_COMPUTO', 'Computadoras e impresoras', 'Mobiliario o equipo.', '1.2.01.010', false)
  ) AS v(codigo, nombre, descripcion, cuenta, obligatoria)
  JOIN contabilidad.cuenta c ON c.codigo = v.cuenta AND lower(COALESCE(c.estado_registro, 'activo')) = 'activo'
ON CONFLICT (codigo) DO NOTHING;

-- ── Numeración de documentos ─────────────────────────────────────────────────────────────
-- Es la misma de la agenda (060): se crea aquí para no depender del orden en que lleguen.
CREATE TABLE IF NOT EXISTS infraestructura.correlativo_documento (
  serie   varchar(10) NOT NULL CHECK (serie ~ '^[A-Z]{2,10}$'),
  gestion integer NOT NULL,
  ultimo  integer NOT NULL,
  PRIMARY KEY (serie, gestion)
);
CREATE OR REPLACE FUNCTION infraestructura.fn_siguiente_numero(p_serie text, p_fecha date)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_gestion integer := EXTRACT(YEAR FROM p_fecha);
  v_numero integer;
BEGIN
  INSERT INTO infraestructura.correlativo_documento AS c (serie, gestion, ultimo) VALUES (p_serie, v_gestion, 1)
  ON CONFLICT (serie, gestion) DO UPDATE SET ultimo = c.ultimo + 1 RETURNING ultimo INTO v_numero;
  RETURN format('%s-%s-%s', p_serie, v_gestion, lpad(v_numero::text, GREATEST(4, length(v_numero::text)), '0'));
END $fn$;

-- ── Balance de apertura ──────────────────────────────────────────────────────────────────

CREATE OR REPLACE VIEW contabilidad.v_apertura_vigente AS
SELECT t.id_transaccion, t.fecha_transaccion AS fecha, m.id_cuenta, m.debe, m.haber
  FROM contabilidad.transaccion t
  JOIN contabilidad.transaccion_movimiento_cuenta m USING (id_transaccion)
 WHERE t.sub_tipo_transaccion LIKE 'BALANCE\_APERTURA%' AND t.id_transaccion_revertida IS NULL
   AND lower(COALESCE(t.estado_registro, 'activo')) = 'activo' AND lower(COALESCE(m.estado_registro, 'activo')) = 'activo'
   AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = t.id_transaccion
                      AND lower(COALESCE(r.estado_registro, 'activo')) = 'activo');
COMMENT ON VIEW contabilidad.v_apertura_vigente IS
  'Líneas del balance de apertura que no fue revertido. Lo que ya está aquí no se contabiliza otra vez.';

-- ── Un documento contabilizado solo se anula ─────────────────────────────────────────────

CREATE OR REPLACE FUNCTION contabilidad.fn_documento_solo_se_anula()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  c_anulacion constant text[] := ARRAY['estado', 'id_transaccion_anulacion', 'id_movimiento_anulacion', 'motivo_anulacion', 'anulado_en', 'anulado_por'];
BEGIN
  IF TG_OP = 'UPDATE' AND to_jsonb(OLD)->>'estado' = 'VIGENTE' AND to_jsonb(NEW)->>'estado' = 'ANULADO'
     AND (to_jsonb(NEW) - c_anulacion) = (to_jsonb(OLD) - c_anulacion) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
    MESSAGE = 'Este documento ya está en contabilidad: no se edita ni se elimina. Anúlalo y registra uno nuevo.';
END $fn$;
