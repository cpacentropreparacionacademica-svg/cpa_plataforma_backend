-- 082_control_del_cierre.sql
-- Propósito:
--   1. Puntos de la lista de control que confirma el contador, y sus marcas por gestión. El sistema
--      no calcula impuestos, depreciación ni provisiones: pregunta si ya se registraron.
--   2. Cuentas del resultado de la gestión y del resultado acumulado, configurables.
--
-- Datos: agrega dos filas a «Cuentas operativas» si las cuentas existen y están activas. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(
  ARRAY['persona.persona', 'contabilidad.configuracion_cuenta_operativa'], 'SHARE ROW EXCLUSIVE');

CREATE TABLE IF NOT EXISTS contabilidad.gestion_control (
  codigo       varchar(30) PRIMARY KEY CHECK (codigo ~ '^[A-Z_]{3,30}$'),
  titulo       varchar(120) NOT NULL,
  ayuda        text NOT NULL,
  orden        smallint NOT NULL DEFAULT 100,
  solo_primera boolean NOT NULL DEFAULT false,
  activo       boolean NOT NULL DEFAULT true
);
COMMENT ON TABLE contabilidad.gestion_control IS 'Puntos que el contador confirma a mano antes de cerrar una gestión.';
COMMENT ON COLUMN contabilidad.gestion_control.solo_primera IS 'Solo se pide en la primera gestión del sistema.';

INSERT INTO contabilidad.gestion_control (codigo, titulo, ayuda, orden, solo_primera) VALUES
  ('SALDOS_APERTURA', 'Saldos de apertura revisados',
   'Confirma que el balance con el que empezó el sistema es el correcto, cuenta por cuenta.', 10, true),
  ('INVENTARIO_FISICO', 'Inventario contado',
   'Se contó la mercadería y las diferencias están registradas.', 20, false),
  ('DEPRECIACION', 'Depreciación registrada',
   'La depreciación de los activos fijos de la gestión está registrada, o no corresponde.', 30, false),
  ('SUELDOS', 'Sueldos, aguinaldo e indemnización',
   'Lo devengado por el personal hasta el último día está registrado, aunque se pague después.', 40, false),
  ('IMPUESTOS', 'Impuestos registrados',
   'El sistema no calcula impuestos. Registra como ajuste los que correspondan a la gestión, o confirma que no hay.', 50, false)
ON CONFLICT (codigo) DO NOTHING;

CREATE TABLE IF NOT EXISTS contabilidad.gestion_control_marca (
  id_gestion bigint NOT NULL REFERENCES contabilidad.gestion_contable (id_gestion),
  codigo     varchar(30) NOT NULL REFERENCES contabilidad.gestion_control (codigo),
  hecho      boolean NOT NULL,
  nota       varchar(500),
  por        bigint REFERENCES persona.persona (id_persona),
  en         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id_gestion, codigo)
);
COMMENT ON TABLE contabilidad.gestion_control_marca IS 'Quién confirmó cada punto y cuándo. Al reabrir vuelven a «no hecho».';

CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_cuenta_de_resultado()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v record;
BEGIN
  SELECT c.codigo, g.sub_tipo INTO v FROM contabilidad.cuenta c
    JOIN contabilidad.grupo_cuenta g ON g.id_grupo_cuenta = c.id_grupo_cuenta WHERE c.id_cuenta = NEW.id_cuenta;
  IF v.sub_tipo IS DISTINCT FROM 'PATRIMONIO' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_cuenta_operativa_tipo', COLUMN = 'id_cuenta',
      MESSAGE = format('La cuenta %s no es de patrimonio y «%s» necesita una que lo sea.', v.codigo, NEW.nombre);
  ELSIF EXISTS (SELECT 1 FROM contabilidad.configuracion_cuenta_operativa o WHERE o.id_cuenta = NEW.id_cuenta
                   AND o.codigo IN ('RESULTADO_GESTION', 'RESULTADO_ACUMULADO') AND o.codigo <> NEW.codigo) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_cuenta_operativa_tipo', COLUMN = 'id_cuenta',
      MESSAGE = 'El resultado de la gestión y el acumulado necesitan cuentas distintas.';
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_cuenta_de_resultado BEFORE INSERT OR UPDATE OF id_cuenta, codigo
  ON contabilidad.configuracion_cuenta_operativa FOR EACH ROW
  WHEN (NEW.codigo IN ('RESULTADO_GESTION', 'RESULTADO_ACUMULADO')) EXECUTE FUNCTION contabilidad.fn_exigir_cuenta_de_resultado();

DO $do$
DECLARE
  v record;
  v_cuenta bigint;
BEGIN
  FOR v IN SELECT * FROM (VALUES
      ('RESULTADO_GESTION', 'Resultado de la gestión', '3.5.001',
       'Recibe la utilidad o pérdida al cerrar la gestión. Por confirmar con el contador.'),
      ('RESULTADO_ACUMULADO', 'Resultados acumulados', '3.4.001',
       'Recibe el resultado del año anterior al abrir la gestión siguiente. Por confirmar con el contador.'))
      AS d(codigo, nombre, cuenta, descripcion) LOOP
    CONTINUE WHEN EXISTS (SELECT 1 FROM contabilidad.configuracion_cuenta_operativa WHERE codigo = v.codigo);
    SELECT c.id_cuenta INTO v_cuenta FROM contabilidad.cuenta c JOIN contabilidad.grupo_cuenta g USING (id_grupo_cuenta)
     WHERE c.codigo = v.cuenta AND g.sub_tipo = 'PATRIMONIO' AND lower(COALESCE(c.estado_registro, 'activo')) = 'activo';
    IF v_cuenta IS NULL THEN
      RAISE WARNING 'La cuenta % no existe, no es de patrimonio o está inactiva: elige «%» en Cuentas operativas antes de cerrar la gestión.', v.cuenta, v.nombre;
      CONTINUE;
    END IF;
    INSERT INTO contabilidad.configuracion_cuenta_operativa (codigo, nombre, descripcion, id_cuenta)
    VALUES (v.codigo, v.nombre, v.descripcion, v_cuenta);
  END LOOP;
END $do$;

SELECT seguridad.fn_auditar_tabla(format('contabilidad.%I', t)::regclass) FROM unnest(ARRAY['gestion_control', 'gestion_control_marca']) AS t;
