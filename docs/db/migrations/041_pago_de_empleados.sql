-- 041_pago_de_empleados.sql
-- Propósito:
--   1. El pago de sueldo dice a quién, de qué mes, por qué medio y con qué asiento.
--   2. Los importes pasan de coma flotante a decimal exacto.
--   3. Cuentas contables configurables para el pago al personal.
--   4. Quitar una restricción contradictoria que impedía guardar el tipo de comisión.
--
-- Datos: los pagos anteriores se conservan; quedan sin empleado y sin asiento porque ese
-- dato nunca se guardó (`id_empleado` y `id_transaccion` nulos).

BEGIN;

DO $$
DECLARE
  v_columna text;
  v_tipo text;
BEGIN
  FOREACH v_columna IN ARRAY ARRAY['haber_basico_pagado', 'comisiones_totales_pagadas',
    'aguinaldos_totales_pagados', 'indemnizacion_total_pagada', 'otros_cargos_pagados'] LOOP
    IF (SELECT data_type FROM information_schema.columns
         WHERE table_schema = 'administracion' AND table_name = 'empleado_registro_pago'
           AND column_name = v_columna) <> 'double precision' THEN CONTINUE; END IF;
    -- Dos decimales, salvo que ya exista un importe que no quepa o que tenga más: no se
    -- recorta ni aborta, y se avisa.
    EXECUTE format('SELECT CASE
        WHEN bool_or(abs(%1$I) >= 1e11 OR %1$I::numeric <> round(%1$I::numeric, 2)) THEN ''numeric''
        ELSE ''numeric(18,2)'' END FROM administracion.empleado_registro_pago', v_columna) INTO v_tipo;
    IF v_tipo = 'numeric' THEN
      RAISE WARNING 'Pagos de sueldo: % tiene importes con más de dos decimales o imposibles. Se conservan sin cambios: ver la consulta 13 de docs/db/diagnostico-ventas-tienda-cuentas.sql.', v_columna;
    END IF;
    EXECUTE format('ALTER TABLE administracion.empleado_registro_pago ALTER COLUMN %1$I TYPE %2$s USING %1$I::numeric',
                   v_columna, v_tipo);
  END LOOP;
END $$;

ALTER TABLE administracion.empleado_registro_pago
  ADD COLUMN IF NOT EXISTS id_empleado bigint,
  ADD COLUMN IF NOT EXISTS anio smallint,
  ADD COLUMN IF NOT EXISTS mes smallint,
  ADD COLUMN IF NOT EXISTS medio_pago varchar(20),
  ADD COLUMN IF NOT EXISTS estado_pago varchar(15) NOT NULL DEFAULT 'PAGADO',
  ADD COLUMN IF NOT EXISTS id_transaccion bigint;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'empleado_registro_pago_id_empleado_fkey') THEN
    ALTER TABLE administracion.empleado_registro_pago
      ADD CONSTRAINT empleado_registro_pago_id_empleado_fkey
        FOREIGN KEY (id_empleado) REFERENCES administracion.empleado (id_empleado),
      ADD CONSTRAINT empleado_registro_pago_id_transaccion_fkey
        FOREIGN KEY (id_transaccion) REFERENCES contabilidad.transaccion (id_transaccion),
      ADD CONSTRAINT empleado_registro_pago_medio_pago_check
        CHECK (medio_pago = ANY (ARRAY['EFECTIVO', 'TRANSFERENCIA']::text[])),
      ADD CONSTRAINT empleado_registro_pago_estado_pago_check
        CHECK (estado_pago = ANY (ARRAY['PAGADO', 'ANULADO']::text[])),
      ADD CONSTRAINT empleado_registro_pago_mes_check CHECK (mes BETWEEN 1 AND 12),
      ADD CONSTRAINT empleado_registro_pago_anio_check CHECK (anio BETWEEN 2000 AND 2200),
      ADD CONSTRAINT ck_empleado_registro_pago_importes CHECK (
        haber_basico_pagado >= 0 AND comisiones_totales_pagadas >= 0 AND aguinaldos_totales_pagados >= 0
        AND indemnizacion_total_pagada >= 0 AND otros_cargos_pagados >= 0) NOT VALID;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS ux_empleado_registro_pago_transaccion
  ON administracion.empleado_registro_pago (id_transaccion) WHERE id_transaccion IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_empleado_registro_pago_empleado
  ON administracion.empleado_registro_pago (id_empleado, anio, mes);

-- Un pago con asiento no se edita: se anula revirtiendo su asiento.
DROP TRIGGER IF EXISTS trg_proteger_documento_contabilizado ON administracion.empleado_registro_pago;
CREATE OR REPLACE FUNCTION administracion.fn_proteger_pago_contabilizado()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad' AS $fn$
DECLARE
  c_auditoria constant text[] := ARRAY['fecha_modificacion', 'id_usuario_modificacion', 'version_registro'];
BEGIN
  IF OLD.id_transaccion IS NULL OR NOT contabilidad.fn_transaccion_contabilizada(OLD.id_transaccion) THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - c_auditoria) = (to_jsonb(OLD) - c_auditoria) THEN RETURN NEW; END IF;
    IF OLD.estado_pago = 'PAGADO' AND NEW.estado_pago = 'ANULADO'
       AND (to_jsonb(NEW) - c_auditoria - 'estado_pago') = (to_jsonb(OLD) - c_auditoria - 'estado_pago')
       AND EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = OLD.id_transaccion) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
    MESSAGE = 'El pago ya está contabilizado y no se edita ni se elimina. Revierte su asiento y registra uno nuevo.';
END $fn$;
CREATE TRIGGER trg_proteger_documento_contabilizado
  BEFORE UPDATE OR DELETE ON administracion.empleado_registro_pago
  FOR EACH ROW EXECUTE FUNCTION administracion.fn_proteger_pago_contabilizado();

-- Indemnización no se configura: el plan de cuentas activo no tiene una cuenta para ella y
-- la decide el contador. Hasta entonces la API la rechaza con un mensaje claro.
INSERT INTO contabilidad.configuracion_cuenta_operativa (codigo, nombre, descripcion, id_cuenta, es_obligatoria)
SELECT cfg.codigo, cfg.nombre, cfg.descripcion, c.id_cuenta, false
  FROM (VALUES
    ('GASTO_SUELDOS', 'Sueldos del personal', 'Se carga al pagar el haber básico.', '5.2.001'),
    ('GASTO_COMISIONES_PERSONAL', 'Comisiones del personal', 'Se carga al pagar comisiones a empleados.', '5.2.001'),
    ('GASTO_AGUINALDO', 'Aguinaldo del personal', 'Se carga al pagar aguinaldos.', '5.2.002'),
    ('GASTO_OTROS_PERSONAL', 'Otros pagos al personal', 'Se carga al pagar otros cargos.', '5.6.002'),
    ('CANAL_PAGO_TRANSFERENCIA', 'Banco para pagos por transferencia', 'Se abona al pagar por transferencia.', '1.1.01.003')
  ) AS cfg(codigo, nombre, descripcion, codigo_cuenta)
  JOIN contabilidad.cuenta c ON c.codigo = cfg.codigo_cuenta
ON CONFLICT (codigo) DO NOTHING;

-- `tipo_comisionable` tenía dos listas sin valores en común ('Fija/Variable' y
-- 'Directa/Indirecta'): ningún valor podía cumplir ambas. La segunda describe cómo se
-- calcula la comisión, que es la otra columna.
ALTER TABLE administracion.empleado_posicion_pago
  DROP CONSTRAINT IF EXISTS empleado_posicion_pago_tipo_comisionable_check1;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'empleado_posicion_pago_tipo_calculo_comisionable_check') THEN
    ALTER TABLE administracion.empleado_posicion_pago
      ADD CONSTRAINT empleado_posicion_pago_tipo_calculo_comisionable_check
        CHECK (tipo_calculo_comisionable = ANY (ARRAY['Directa', 'Indirecta']::text[])) NOT VALID;
  END IF;
END $$;

COMMIT;
