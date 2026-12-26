-- 073_cobros_y_liquidaciones.sql
-- Propósito:
--   1. Recibos: el pago de una deuda de un alumno, o la entrega de lo que debía un tutor. Y
--      devoluciones: el efectivo que se le entrega a un alumno de su saldo a favor.
--   2. Liquidación de tutores sobre `pago_tutor`, que ya existía: gana su número, los minutos
--      reales de cada clase, las faltas y cancelaciones tardías, y sus dos asientos.
--
-- La deuda no se guarda aquí: son las partidas abiertas (070). El recibo dice quién pagó, cómo y
-- a qué; el saldo sale del mayor.
--
-- Una clase no se paga dos veces: hay un único renglón vigente por clase y por cita. Al anular la
-- liquidación sus renglones dejan de estar vigentes y la clase se puede volver a liquidar.
--
-- Datos: los renglones anteriores siguen vigentes, salvo los de liquidaciones ya anuladas.
-- Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.pago_tutor', 'contabilidad.pago_tutor_detalle',
  'contabilidad.transaccion', 'servicios_educativos.cita', 'contabilidad.declaracion_cobro'], 'ACCESS EXCLUSIVE');

CREATE TABLE IF NOT EXISTS contabilidad.recibo_cobro (
  id_recibo          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero             varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^RC-[0-9]{4}-[0-9]{4,}$'),
  id_estudiante      bigint REFERENCES persona.persona_estudiante (id_persona),
  id_tutor           bigint REFERENCES persona.persona_tutor (id_tutor),
  fecha              date NOT NULL,
  efectivo           numeric(12,2) NOT NULL DEFAULT 0 CHECK (efectivo >= 0),
  qr                 numeric(12,2) NOT NULL DEFAULT 0 CHECK (qr >= 0),
  referencia_qr      varchar(80),
  saldo_a_favor      numeric(12,2) NOT NULL DEFAULT 0 CHECK (saldo_a_favor >= 0),
  queda_a_favor      numeric(12,2) NOT NULL DEFAULT 0 CHECK (queda_a_favor >= 0),
  observacion        varchar(200),
  id_transaccion     bigint NOT NULL UNIQUE REFERENCES contabilidad.transaccion (id_transaccion),
  fecha_registro     timestamptz NOT NULL DEFAULT now(),
  id_usuario_creador bigint,
  CONSTRAINT ck_recibo_titular CHECK (num_nonnulls(id_estudiante, id_tutor) = 1),
  CONSTRAINT ck_recibo_importe CHECK (efectivo + qr + saldo_a_favor > 0),
  CONSTRAINT ck_recibo_saldo_a_favor CHECK (saldo_a_favor = 0 OR id_estudiante IS NOT NULL),
  CONSTRAINT ck_recibo_queda_a_favor CHECK (queda_a_favor = 0 OR (id_estudiante IS NOT NULL AND saldo_a_favor = 0 AND queda_a_favor < efectivo + qr)),
  CONSTRAINT ck_recibo_referencia CHECK (qr = 0 OR btrim(referencia_qr) <> '')
);
COMMENT ON TABLE contabilidad.recibo_cobro IS
  'Cobro de una deuda. Está anulado si su asiento tiene inverso; no se edita.';
COMMENT ON COLUMN contabilidad.recibo_cobro.saldo_a_favor IS 'Parte que no es dinero nuevo: se pagó con lo que el alumno ya tenía a favor.';
COMMENT ON COLUMN contabilidad.recibo_cobro.queda_a_favor IS 'Lo que pagó por encima de su deuda y se confirmó dejar a su favor.';
CREATE INDEX IF NOT EXISTS ix_recibo_cobro_estudiante ON contabilidad.recibo_cobro (id_estudiante, fecha) WHERE id_estudiante IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_recibo_cobro_tutor ON contabilidad.recibo_cobro (id_tutor, fecha) WHERE id_tutor IS NOT NULL;
CREATE OR REPLACE TRIGGER trg_historial_inmutable BEFORE UPDATE OR DELETE ON contabilidad.recibo_cobro
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_historial_inmutable();

CREATE TABLE IF NOT EXISTS contabilidad.devolucion_saldo (
  id_devolucion      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero             varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^DV-[0-9]{4}-[0-9]{4,}$'),
  id_estudiante      bigint NOT NULL REFERENCES persona.persona_estudiante (id_persona),
  fecha              date NOT NULL,
  importe            numeric(12,2) NOT NULL CHECK (importe > 0),
  motivo             varchar(200) NOT NULL CHECK (btrim(motivo) <> ''),
  id_transaccion     bigint NOT NULL UNIQUE REFERENCES contabilidad.transaccion (id_transaccion),
  fecha_registro     timestamptz NOT NULL DEFAULT now(),
  id_usuario_creador bigint
);
COMMENT ON TABLE contabilidad.devolucion_saldo IS
  'Efectivo entregado a un alumno de su saldo a favor. Está anulada si su asiento tiene inverso; no se edita.';
CREATE INDEX IF NOT EXISTS ix_devolucion_saldo_estudiante ON contabilidad.devolucion_saldo (id_estudiante, fecha);
CREATE OR REPLACE TRIGGER trg_historial_inmutable BEFORE UPDATE OR DELETE ON contabilidad.devolucion_saldo
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_historial_inmutable();

-- ── Liquidación ──────────────────────────────────────────────────────────────────────────

ALTER TABLE contabilidad.pago_tutor
  ADD COLUMN IF NOT EXISTS numero varchar(20) UNIQUE CONSTRAINT ck_pago_tutor_numero CHECK (numero ~ '^LQ-[0-9]{4}-[0-9]{4,}$'),
  ADD COLUMN IF NOT EXISTS motivo_ajuste varchar(200),
  ADD COLUMN IF NOT EXISTS descuento_faltantes numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS medio_pago varchar(20),
  ADD COLUMN IF NOT EXISTS id_transaccion_devengo bigint REFERENCES contabilidad.transaccion (id_transaccion),
  ADD COLUMN IF NOT EXISTS id_transaccion_pago bigint REFERENCES contabilidad.transaccion (id_transaccion),
  ADD COLUMN IF NOT EXISTS id_usuario_creador bigint,
  ADD COLUMN IF NOT EXISTS id_usuario_modificacion bigint,
  ADD COLUMN IF NOT EXISTS id_usuario_aprobacion bigint,
  ADD COLUMN IF NOT EXISTS id_usuario_pago bigint;
ALTER TABLE contabilidad.pago_tutor DROP CONSTRAINT IF EXISTS ck_pago_tutor_liquidacion;
ALTER TABLE contabilidad.pago_tutor ADD CONSTRAINT ck_pago_tutor_liquidacion CHECK (numero IS NULL OR (
  (ajustes = 0 OR btrim(motivo_ajuste) <> '') AND total >= 0 AND descuento_faltantes BETWEEN 0 AND total
  AND (estado_pago NOT IN ('APROBADO', 'PAGADO') OR id_transaccion_devengo IS NOT NULL)
  AND (estado_pago = 'PAGADO') = (id_transaccion_pago IS NOT NULL)
  AND (medio_pago IS NULL OR medio_pago = ANY (ARRAY['EFECTIVO', 'TRANSFERENCIA', 'DESCUENTO']::text[]))));
ALTER TABLE contabilidad.pago_tutor ADD COLUMN IF NOT EXISTS pagado_en timestamp;
COMMENT ON COLUMN contabilidad.pago_tutor.pagado_en IS
  'Cuándo se registró el pago, en hora de La Paz. `fecha_pago` es la fecha del asiento, que puede ser otra. Nulo en los anteriores.';
COMMENT ON COLUMN contabilidad.pago_tutor.descuento_faltantes IS
  'Efectivo que el tutor debía entregar y se descuenta de este pago. El gasto sigue siendo el total.';

ALTER TABLE contabilidad.pago_tutor_detalle
  ALTER COLUMN id_clase DROP NOT NULL,
  ALTER COLUMN horas_pasadas DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS id_cita bigint REFERENCES servicios_educativos.cita (id_cita),
  ADD COLUMN IF NOT EXISTS concepto varchar(20) NOT NULL DEFAULT 'CLASE',
  ADD COLUMN IF NOT EXISTS segundos integer,
  ADD COLUMN IF NOT EXISTS importe numeric(12,2),
  ADD COLUMN IF NOT EXISTS vigente boolean NOT NULL DEFAULT true;
ALTER TABLE contabilidad.pago_tutor_detalle DROP CONSTRAINT IF EXISTS ck_pago_tutor_detalle_concepto;
ALTER TABLE contabilidad.pago_tutor_detalle ADD CONSTRAINT ck_pago_tutor_detalle_concepto CHECK (
  concepto = ANY (ARRAY['CLASE', 'FALTA', 'CANCELACION_TARDIA']::text[])
  AND num_nonnulls(id_clase, id_cita) > 0
  AND (importe IS NULL OR importe >= 0)
  AND (CASE WHEN concepto = 'CLASE' THEN id_clase IS NOT NULL AND (horas_pasadas IS NOT NULL OR segundos > 0) ELSE id_clase IS NULL END));
COMMENT ON COLUMN contabilidad.pago_tutor_detalle.segundos IS
  'Tiempo real de la clase, desde Iniciar hasta el cierre. No se redondea: solo el importe, al centavo.';
COMMENT ON COLUMN contabilidad.pago_tutor_detalle.vigente IS 'Falso si la liquidación se anuló: la clase vuelve a estar por pagar.';

DROP INDEX IF EXISTS contabilidad.ux_pago_tutor_detalle_clase_unica;
CREATE UNIQUE INDEX IF NOT EXISTS ux_pago_tutor_detalle_clase ON contabilidad.pago_tutor_detalle (id_clase) WHERE vigente;
CREATE UNIQUE INDEX IF NOT EXISTS ux_pago_tutor_detalle_cita ON contabilidad.pago_tutor_detalle (id_cita) WHERE vigente;

ALTER TABLE contabilidad.pago_tutor_detalle DISABLE TRIGGER trg_proteger_detalle_pago_tutor;
UPDATE contabilidad.pago_tutor_detalle d SET vigente = false
  FROM contabilidad.pago_tutor p WHERE p.id_pago_tutor = d.id_pago_tutor AND p.estado_pago = 'ANULADO' AND d.vigente;
ALTER TABLE contabilidad.pago_tutor_detalle ENABLE TRIGGER trg_proteger_detalle_pago_tutor;

-- Los renglones de una liquidación aprobada están congelados: solo pierden vigencia al anularla.
CREATE OR REPLACE FUNCTION contabilidad.fn_proteger_detalle_pago_tutor()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_estado text;
  v_numero text;
BEGIN
  SELECT p.estado_pago, p.numero INTO v_estado, v_numero FROM contabilidad.pago_tutor p WHERE p.id_pago_tutor = OLD.id_pago_tutor;
  IF v_estado IN ('PAGADO', 'ANULADO') OR (v_estado = 'APROBADO' AND v_numero IS NOT NULL
       AND (TG_OP = 'DELETE' OR to_jsonb(NEW) - 'vigente'::text <> to_jsonb(OLD) - 'vigente'::text OR NEW.vigente)) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_liquidacion_cerrada',
      MESSAGE = format('El detalle pertenece a una liquidación en estado %s y no puede modificarse. '
        || 'La tarifa aplicada queda congelada al liquidar.', v_estado);
  END IF;
  RETURN COALESCE(NEW, OLD);
END $fn$;

-- Igual que antes, más una salida: al anular el asiento de pago, lo pagado vuelve a estar aprobado.
CREATE OR REPLACE FUNCTION contabilidad.fn_pago_tutor_transicion_estado()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  NEW.version_registro := OLD.version_registro + 1;
  IF NEW.estado_pago IS NOT DISTINCT FROM OLD.estado_pago THEN
    IF (OLD.estado_pago IN ('PAGADO', 'ANULADO') OR (OLD.estado_pago = 'APROBADO' AND OLD.numero IS NOT NULL))
       AND (NEW.subtotal, NEW.ajustes, NEW.total) IS DISTINCT FROM (OLD.subtotal, OLD.ajustes, OLD.total) THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_liquidacion_cerrada',
        MESSAGE = format('El pago a tutor %s está %s: sus importes no pueden modificarse.', COALESCE(OLD.numero, OLD.id_pago_tutor::text), OLD.estado_pago);
    END IF;
    RETURN NEW;
  END IF;

  IF NOT (
       (OLD.estado_pago = 'BORRADOR' AND NEW.estado_pago IN ('APROBADO', 'ANULADO'))
    OR (OLD.estado_pago = 'APROBADO' AND NEW.estado_pago IN ('PAGADO', 'ANULADO'))
    OR (OLD.estado_pago = 'PAGADO' AND NEW.estado_pago = 'APROBADO' AND EXISTS (
          SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = OLD.id_transaccion_pago))
  ) OR (OLD.estado_pago = 'APROBADO' AND NEW.estado_pago = 'ANULADO' AND OLD.id_transaccion_devengo IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = OLD.id_transaccion_devengo)) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_liquidacion_cerrada',
      MESSAGE = format('Transición de estado no permitida en pago a tutor: %s -> %s. '
        || 'El flujo válido es BORRADOR -> APROBADO -> PAGADO, con ANULADO disponible antes del pago.', OLD.estado_pago, NEW.estado_pago);
  END IF;

  IF NEW.estado_pago = 'APROBADO' AND NEW.fecha_aprobacion IS NULL THEN NEW.fecha_aprobacion := now(); END IF;
  IF NEW.estado_pago = 'PAGADO' AND NEW.fecha_pago IS NULL THEN NEW.fecha_pago := now(); END IF;
  NEW.pagado_en := CASE WHEN NEW.estado_pago = 'PAGADO' THEN servicios_educativos.fn_agenda_ahora() END;
  RETURN NEW;
END $fn$;

-- El subtotal es la suma de sus renglones: se comprueba al terminar, no se confía en quien escribe.
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_liquidacion_cuadrada()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  p contabilidad.pago_tutor;
  v_suma numeric;
BEGIN
  SELECT * INTO p FROM contabilidad.pago_tutor WHERE id_pago_tutor = NEW.id_pago_tutor;
  IF NOT FOUND OR p.numero IS NULL OR p.estado_pago = 'ANULADO' THEN RETURN NULL; END IF;
  SELECT COALESCE(SUM(importe), 0) INTO v_suma FROM contabilidad.pago_tutor_detalle WHERE id_pago_tutor = p.id_pago_tutor AND vigente;
  IF v_suma <> p.subtotal THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_liquidacion_cuadra',
      MESSAGE = format('La liquidación %s suma Bs %s y sus clases Bs %s. No se guardó nada.', p.numero, p.subtotal, v_suma);
  END IF;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_liquidacion_cuadrada ON contabilidad.pago_tutor;
CREATE CONSTRAINT TRIGGER trg_liquidacion_cuadrada AFTER INSERT OR UPDATE ON contabilidad.pago_tutor
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_exigir_liquidacion_cuadrada();
DROP TRIGGER IF EXISTS trg_liquidacion_cuadrada ON contabilidad.pago_tutor_detalle;
CREATE CONSTRAINT TRIGGER trg_liquidacion_cuadrada AFTER INSERT OR UPDATE ON contabilidad.pago_tutor_detalle
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_exigir_liquidacion_cuadrada();

-- Todo lo que se debe a un tutor y no está en una liquidación vigente. Las seis primeras columnas son
-- las de siempre; la tarifa de una clase del calendario es la que se congeló al agendarla; sin cita, la de
-- `fn_pago_hora_tutor`, que nunca convierte «sin definir» en cero. Se suman
-- los cargos por falta o cancelación tardía. `confirmada`: contabilidad ya la revisó (nula: sin calendario).
CREATE OR REPLACE VIEW contabilidad.v_pendientes_pago_tutor AS
WITH pendiente AS (
  SELECT k.id_clase, k.id_tutor, k.hora_llegada, k.hora_salida, COALESCE(c.tarifa_tutor_hora, g.pago_hora)::numeric(12,2) AS tarifa,
         c.id_cita, 'CLASE' AS concepto, EXTRACT(EPOCH FROM k.hora_salida - k.hora_llegada) AS segundos, NULL::numeric AS cargo
    FROM servicios_educativos.clase_por_hora k
    CROSS JOIN LATERAL servicios_educativos.fn_pago_hora_tutor(k.id_tutor, k.hora_llegada::date) g
    LEFT JOIN servicios_educativos.cita c ON c.id_clase = k.id_clase
   WHERE k.estado_operativo = 'CERRADA'
  UNION ALL
  SELECT NULL, c.id_tutor::int, c.inicio, NULL, c.tarifa_tutor_hora::numeric(12,2), c.id_cita,
         CASE c.estado WHEN 'CANCELADA' THEN 'CANCELACION_TARDIA' ELSE 'FALTA' END, NULL, c.pago_tutor_cargo
    FROM servicios_educativos.cita c
   WHERE c.id_clase IS NULL AND c.pago_tutor_cargo > 0 AND c.estado_registro = 'Activo'
)
SELECT p.id_clase, p.id_tutor, p.hora_llegada, p.hora_salida, p.segundos / 60.0 AS minutos_real, p.tarifa AS tarifa_hora_actual,
       p.id_cita, p.concepto, p.segundos::int AS segundos,
       COALESCE(p.cargo, round(p.tarifa * p.segundos / 3600, 2))::numeric(12,2) AS importe,
       CASE WHEN p.id_cita IS NOT NULL THEN EXISTS (SELECT 1 FROM contabilidad.declaracion_cobro d
                                                     WHERE d.id_cita = p.id_cita AND d.estado = 'CONFIRMADA') END AS confirmada
  FROM pendiente p
 WHERE NOT EXISTS (SELECT 1 FROM contabilidad.pago_tutor_detalle d
                    WHERE d.vigente AND (d.id_clase = p.id_clase OR d.id_cita = p.id_cita));

SELECT seguridad.fn_auditar_tabla('contabilidad.recibo_cobro');
SELECT seguridad.fn_auditar_tabla('contabilidad.devolucion_saldo');
