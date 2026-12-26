-- 071_paquetes_por_horas.sql
-- Propósito:
--   Paquetes de horas de un alumno, con vencimiento, y su kardex.
--
-- Cómo se lleva el saldo:
--   * el kardex (`paquete_movimiento`) es la verdad y solo se agrega. Un trigger mantiene los
--     contadores del paquete; nadie más los escribe;
--   * al cerrar la clase los minutos se RESERVAN; al confirmar el contador se CONSUMEN. Así dos
--     clases no gastan la misma hora mientras esperan confirmación, y el asiento sigue naciendo
--     una sola vez. Un CHECK impide que reservado + usado + vencido pase de lo comprado;
--   * cada minuto lleva el valor con que se compró. El último libera el resto exacto de centavos.
--
-- Cuadre con el mayor (cuenta de paquetes de cada alumno), exigido al terminar cada transacción:
--     saldo del mayor = valor por usar de sus paquetes + prepago sin horas
--   «Prepago sin horas» es lo que entró a esa cuenta sin un paquete por horas: el parte de clases
--   y los asientos manuales de la etapa 1. El parte solo puede gastar ese prepago, nunca el dinero
--   que respalda horas vendidas.
--
-- Datos: lo que hoy hay en esas cuentas queda como prepago sin horas; no se inventan horas.
-- Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.transaccion', 'contabilidad.transaccion_movimiento_cuenta',
  'contabilidad.cuenta_asignacion', 'persona.persona_estudiante', 'servicios_educativos.paquetes_producto_educativo',
  'servicios_educativos.agenda_regla'], 'ACCESS EXCLUSIVE');

ALTER TABLE servicios_educativos.agenda_regla
  ADD COLUMN IF NOT EXISTS vigencia_paquete_dias integer NOT NULL DEFAULT 180
    CONSTRAINT ck_agenda_regla_vigencia_paquete CHECK (vigencia_paquete_dias BETWEEN 0 AND 3650);
COMMENT ON COLUMN servicios_educativos.agenda_regla.vigencia_paquete_dias IS
  'Días que dura un paquete de horas si su catálogo no dice otra cosa. 0: no vence. Valor inicial por confirmar.';
ALTER TABLE servicios_educativos.paquetes_producto_educativo
  ADD COLUMN IF NOT EXISTS vigencia_dias integer
    CONSTRAINT ck_paquete_vigencia_dias CHECK (vigencia_dias BETWEEN 0 AND 3650);
COMMENT ON COLUMN servicios_educativos.paquetes_producto_educativo.vigencia_dias IS
  'Días desde la venta hasta que vence. 0: no vence. Vacío: lo que digan las reglas vigentes.';

CREATE TABLE IF NOT EXISTS contabilidad.paquete_alumno (
  id_paquete_alumno       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero                  varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^PQ-[0-9]{4}-[0-9]{4,}$'),
  id_estudiante           bigint NOT NULL REFERENCES persona.persona_estudiante (id_persona),
  id_paquete              bigint REFERENCES servicios_educativos.paquetes_producto_educativo (id_paquete),
  nombre                  varchar(120) NOT NULL,
  minutos                 integer NOT NULL CHECK (minutos BETWEEN 1 AND 60000),
  precio                  numeric(12,2) NOT NULL CHECK (precio > 0),
  efectivo                numeric(12,2) NOT NULL DEFAULT 0 CHECK (efectivo >= 0),
  qr                      numeric(12,2) NOT NULL DEFAULT 0 CHECK (qr >= 0),
  referencia_qr           varchar(80),
  debe                    numeric(12,2) NOT NULL DEFAULT 0 CHECK (debe >= 0),
  fecha_venta             date NOT NULL,
  vence                   date,
  estado                  varchar(20) NOT NULL DEFAULT 'VIGENTE' CHECK (estado = ANY (ARRAY['VIGENTE', 'ANULADO']::text[])),
  reservados              integer NOT NULL DEFAULT 0 CHECK (reservados >= 0),
  usados                  integer NOT NULL DEFAULT 0 CHECK (usados >= 0),
  vencidos                integer NOT NULL DEFAULT 0 CHECK (vencidos >= 0),
  valor_usado             numeric(12,2) NOT NULL DEFAULT 0,
  id_transaccion          bigint REFERENCES contabilidad.transaccion (id_transaccion),
  observacion             varchar(200),
  fecha_registro          timestamptz NOT NULL DEFAULT now(),
  fecha_modificacion      timestamptz,
  version_registro        integer NOT NULL DEFAULT 1,
  id_usuario_creador      bigint,
  id_usuario_modificacion bigint,
  CONSTRAINT ck_paquete_pago CHECK (efectivo + qr + debe = precio),
  CONSTRAINT ck_paquete_referencia CHECK (qr = 0 OR btrim(referencia_qr) <> ''),
  CONSTRAINT ck_paquete_vence CHECK (vence >= fecha_venta),
  CONSTRAINT ck_paquete_minutos CHECK (reservados + usados + vencidos <= minutos),
  CONSTRAINT ck_paquete_valor CHECK (valor_usado BETWEEN 0 AND precio
    AND (usados + vencidos < minutos OR valor_usado = precio) AND (usados + vencidos > 0 OR valor_usado = 0)),
  CONSTRAINT ck_paquete_anulado CHECK (estado = 'VIGENTE' OR reservados + usados + vencidos = 0)
);
COMMENT ON TABLE contabilidad.paquete_alumno IS
  'Paquete de horas vendido a un alumno. Los contadores los mantiene su kardex.';
CREATE INDEX IF NOT EXISTS ix_paquete_alumno_estudiante ON contabilidad.paquete_alumno (id_estudiante, vence, id_paquete_alumno);
CREATE INDEX IF NOT EXISTS ix_paquete_alumno_transaccion ON contabilidad.paquete_alumno (id_transaccion);

CREATE TABLE IF NOT EXISTS contabilidad.paquete_movimiento (
  id_movimiento      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_paquete_alumno  bigint NOT NULL REFERENCES contabilidad.paquete_alumno (id_paquete_alumno),
  tipo               varchar(20) NOT NULL CHECK (tipo = ANY (ARRAY[
    'COMPRA', 'RESERVA', 'LIBERACION', 'CONSUMO', 'DEVOLUCION', 'VENCIMIENTO', 'REACTIVACION', 'ANULACION', 'PRORROGA']::text[])),
  minutos            integer NOT NULL CHECK (minutos >= 0),
  valor              numeric(12,2) NOT NULL DEFAULT 0 CHECK (valor >= 0),
  fecha              date NOT NULL,
  id_declaracion     bigint,
  id_transaccion     bigint REFERENCES contabilidad.transaccion (id_transaccion),
  motivo             varchar(200),
  id_usuario         bigint,
  momento            timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT ck_paquete_movimiento_minutos CHECK (minutos > 0 OR tipo = 'PRORROGA'),
  CONSTRAINT ck_paquete_movimiento_origen CHECK (id_declaracion IS NOT NULL OR tipo NOT IN ('RESERVA', 'LIBERACION', 'CONSUMO', 'DEVOLUCION'))
);
COMMENT ON TABLE contabilidad.paquete_movimiento IS
  'Kardex de los paquetes. Solo se agrega. DEVOLUCION: se anuló la confirmación y lo usado vuelve a estar reservado.';
CREATE INDEX IF NOT EXISTS ix_paquete_movimiento_paquete ON contabilidad.paquete_movimiento (id_paquete_alumno, id_movimiento);
CREATE INDEX IF NOT EXISTS ix_paquete_movimiento_declaracion ON contabilidad.paquete_movimiento (id_declaracion) WHERE id_declaracion IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_paquete_movimiento_transaccion ON contabilidad.paquete_movimiento (id_transaccion) WHERE id_transaccion IS NOT NULL;

-- Valor de los próximos `p_minutos`: acumulado redondeado menos lo ya usado. No pierde centavos.
CREATE OR REPLACE FUNCTION contabilidad.fn_paquete_valor(
  p_precio numeric, p_minutos_total integer, p_ya_usados integer, p_valor_usado numeric, p_minutos integer)
RETURNS numeric LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $fn$
  SELECT CASE WHEN p_ya_usados + p_minutos >= p_minutos_total THEN p_precio - p_valor_usado
              ELSE GREATEST(round(p_precio * (p_ya_usados + p_minutos) / p_minutos_total, 2) - p_valor_usado, 0) END
$fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_paquete_kardex()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  p contabilidad.paquete_alumno;
  m constant integer := NEW.minutos;
BEGIN
  SELECT * INTO p FROM contabilidad.paquete_alumno WHERE id_paquete_alumno = NEW.id_paquete_alumno FOR UPDATE;
  IF p.estado = 'ANULADO' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_paquete_en_uso',
      MESSAGE = format('El paquete %s está anulado.', p.numero);
  END IF;
  IF NEW.tipo IN ('CONSUMO', 'VENCIMIENTO') THEN
    NEW.valor := contabilidad.fn_paquete_valor(p.precio, p.minutos, p.usados + p.vencidos, p.valor_usado, m);
  ELSIF NEW.tipo = 'ANULACION' AND p.reservados + p.usados + p.vencidos > 0 THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_paquete_en_uso',
      MESSAGE = format('El paquete %s ya tiene horas usadas, reservadas o vencidas: anula primero esos documentos.', p.numero);
  END IF;
  UPDATE contabilidad.paquete_alumno SET
    reservados = reservados + CASE NEW.tipo WHEN 'RESERVA' THEN m WHEN 'LIBERACION' THEN -m WHEN 'CONSUMO' THEN -m WHEN 'DEVOLUCION' THEN m ELSE 0 END,
    usados = usados + CASE NEW.tipo WHEN 'CONSUMO' THEN m WHEN 'DEVOLUCION' THEN -m ELSE 0 END,
    vencidos = vencidos + CASE NEW.tipo WHEN 'VENCIMIENTO' THEN m WHEN 'REACTIVACION' THEN -m ELSE 0 END,
    valor_usado = valor_usado + CASE WHEN NEW.tipo IN ('CONSUMO', 'VENCIMIENTO') THEN NEW.valor
                                     WHEN NEW.tipo IN ('DEVOLUCION', 'REACTIVACION') THEN -NEW.valor ELSE 0 END,
    estado = CASE NEW.tipo WHEN 'ANULACION' THEN 'ANULADO' ELSE estado END,
    fecha_modificacion = now(), version_registro = version_registro + 1, id_usuario_modificacion = NEW.id_usuario
  WHERE id_paquete_alumno = NEW.id_paquete_alumno;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_paquete_kardex BEFORE INSERT ON contabilidad.paquete_movimiento
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_paquete_kardex();

CREATE OR REPLACE FUNCTION contabilidad.fn_historial_inmutable()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_historial_inmutable',
    MESSAGE = 'Este registro es historial: no se edita ni se borra.';
END $fn$;
CREATE OR REPLACE TRIGGER trg_historial_inmutable BEFORE UPDATE OR DELETE ON contabilidad.paquete_movimiento
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_historial_inmutable();

-- Lo vendido no cambia; los contadores, solo desde el kardex; el vencimiento, con una prórroga.
CREATE OR REPLACE FUNCTION contabilidad.fn_proteger_paquete()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_libres text[] := ARRAY['fecha_modificacion', 'version_registro', 'id_usuario_modificacion', 'observacion'];
  c_kardex constant text[] := ARRAY['reservados', 'usados', 'vencidos', 'valor_usado', 'estado'];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF pg_trigger_depth() > 1 THEN v_libres := v_libres || c_kardex; END IF;
    IF OLD.id_transaccion IS NULL THEN v_libres := v_libres || 'id_transaccion'::text; END IF;
    IF OLD.estado = 'VIGENTE' AND (NEW.vence IS NULL OR NEW.vence > OLD.vence) THEN v_libres := v_libres || 'vence'::text; END IF;
    IF to_jsonb(NEW) - v_libres = to_jsonb(OLD) - v_libres THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_auxiliar_derivado',
    MESSAGE = 'Un paquete vendido no se edita ni se borra: se corrige anulándolo.';
END $fn$;
CREATE OR REPLACE TRIGGER trg_proteger_paquete BEFORE UPDATE OR DELETE ON contabilidad.paquete_alumno
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_proteger_paquete();

-- ── Prepago sin horas ────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS contabilidad.prepago_sin_horas (
  id_cuenta     bigint PRIMARY KEY REFERENCES contabilidad.cuenta (id_cuenta),
  -- Con movimientos, la ficha ya no se borra: la retiene la cuenta. Sin ellos, esta fila no debe estorbar.
  id_estudiante bigint NOT NULL REFERENCES persona.persona_estudiante (id_persona) ON DELETE CASCADE,
  importe       numeric(14,2) NOT NULL DEFAULT 0
);
COMMENT ON TABLE contabilidad.prepago_sin_horas IS
  'Dinero anticipado de cada alumno que no compró horas. Lo mantiene el mayor.';

INSERT INTO contabilidad.prepago_sin_horas (id_cuenta, id_estudiante, importe)
SELECT a.id_cuenta, MIN(a.id_persona_estudiante), SUM(m.haber - m.debe)
  FROM (SELECT DISTINCT id_cuenta, id_persona_estudiante FROM contabilidad.cuenta_asignacion
         WHERE entidad_tipo = 'ESTUDIANTE_PAQUETE_DIFERIDO' AND id_persona_estudiante IS NOT NULL) a
  JOIN contabilidad.v_movimiento_contable m USING (id_cuenta)
 WHERE NOT EXISTS (SELECT 1 FROM contabilidad.prepago_sin_horas s WHERE s.id_cuenta = a.id_cuenta)
 GROUP BY a.id_cuenta;

CREATE OR REPLACE FUNCTION contabilidad.fn_movimiento_de_paquete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_alumno bigint;
BEGIN
  SELECT a.id_persona_estudiante INTO v_alumno FROM contabilidad.cuenta_asignacion a
   WHERE a.id_cuenta = NEW.id_cuenta AND a.entidad_tipo = 'ESTUDIANTE_PAQUETE_DIFERIDO' AND a.id_persona_estudiante IS NOT NULL LIMIT 1;
  IF v_alumno IS NULL OR current_setting('cpa.paquete_motor', true) = 'si' OR EXISTS (
       SELECT 1 FROM contabilidad.transaccion t JOIN contabilidad.paquete_movimiento k ON k.id_transaccion = t.id_transaccion_revertida
        WHERE t.id_transaccion = NEW.id_transaccion) THEN
    RETURN NULL;
  END IF;
  INSERT INTO contabilidad.prepago_sin_horas AS s (id_cuenta, id_estudiante, importe)
  VALUES (NEW.id_cuenta, v_alumno, NEW.haber - NEW.debe)
  ON CONFLICT (id_cuenta) DO UPDATE SET importe = s.importe + EXCLUDED.importe;
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_movimiento_de_paquete AFTER INSERT ON contabilidad.transaccion_movimiento_cuenta
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_movimiento_de_paquete();
CREATE OR REPLACE TRIGGER trg_solo_desde_el_mayor BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.prepago_sin_horas
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_solo_desde_el_mayor();

-- Una cuenta que recibe titular después de tener movimientos.
CREATE OR REPLACE FUNCTION contabilidad.fn_titular_a_prepago()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  IF NEW.entidad_tipo = 'ESTUDIANTE_PAQUETE_DIFERIDO' AND NEW.id_persona_estudiante IS NOT NULL THEN
    INSERT INTO contabilidad.prepago_sin_horas (id_cuenta, id_estudiante, importe)
    SELECT NEW.id_cuenta, NEW.id_persona_estudiante, COALESCE(SUM(m.haber - m.debe), 0)
      FROM contabilidad.v_movimiento_contable m WHERE m.id_cuenta = NEW.id_cuenta
    ON CONFLICT (id_cuenta) DO NOTHING;
  END IF;
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_titular_a_prepago AFTER INSERT OR UPDATE OF id_cuenta, entidad_tipo ON contabilidad.cuenta_asignacion
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_titular_a_prepago();

-- ── Cuadre al terminar la transacción ────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION contabilidad.fn_paquetes_por_usar(p_estudiante bigint)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT COALESCE(SUM(precio - valor_usado), 0) FROM contabilidad.paquete_alumno
   WHERE id_estudiante = p_estudiante AND estado = 'VIGENTE'
$fn$;

-- Sustituye el cuerpo de la 042: el mismo control, ahora separado de lo que respalda horas.
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_saldo_paquete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_cuenta bigint;
  v_alumno bigint;
  v_mayor numeric;
  v_libre numeric;
BEGIN
  IF TG_TABLE_NAME = 'transaccion_movimiento_cuenta' THEN
    v_cuenta := NEW.id_cuenta;
    SELECT a.id_persona_estudiante INTO v_alumno FROM contabilidad.cuenta_asignacion a
     WHERE a.id_cuenta = v_cuenta AND a.entidad_tipo = 'ESTUDIANTE_PAQUETE_DIFERIDO' AND a.id_persona_estudiante IS NOT NULL LIMIT 1;
    IF v_alumno IS NULL THEN RETURN NULL; END IF;
  ELSE
    SELECT p.id_estudiante INTO v_alumno FROM contabilidad.paquete_alumno p WHERE p.id_paquete_alumno = NEW.id_paquete_alumno;
  END IF;
  -- La misma clave que usa la API (3702, alumno).
  PERFORM pg_advisory_xact_lock(3702, v_alumno::int);
  SELECT COALESCE(SUM(m.haber - m.debe), 0) INTO v_mayor
    FROM contabilidad.v_movimiento_contable m
   WHERE m.id_cuenta IN (SELECT a.id_cuenta FROM contabilidad.cuenta_asignacion a
                          WHERE a.entidad_tipo = 'ESTUDIANTE_PAQUETE_DIFERIDO' AND a.id_persona_estudiante = v_alumno);
  SELECT COALESCE(SUM(importe), 0) INTO v_libre FROM contabilidad.prepago_sin_horas WHERE id_estudiante = v_alumno;
  IF v_libre < 0 THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_saldo_paquete',
      MESSAGE = format('El alumno ya usó parte de ese paquete: el asiento dejaría su saldo en Bs %s. '
        || 'Anula primero las clases cobradas con el paquete.', v_libre);
  END IF;
  IF v_mayor <> v_libre + contabilidad.fn_paquetes_por_usar(v_alumno) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_auxiliar_paquete',
      MESSAGE = format('Los paquetes del alumno (Bs %s) no coinciden con su cuenta contable (Bs %s). No se guardó nada.',
        v_libre + contabilidad.fn_paquetes_por_usar(v_alumno), v_mayor);
  END IF;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_saldo_paquete ON contabilidad.transaccion_movimiento_cuenta;
CREATE CONSTRAINT TRIGGER trg_saldo_paquete AFTER INSERT ON contabilidad.transaccion_movimiento_cuenta
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_exigir_saldo_paquete();
DROP TRIGGER IF EXISTS trg_saldo_paquete ON contabilidad.paquete_movimiento;
CREATE CONSTRAINT TRIGGER trg_saldo_paquete AFTER INSERT ON contabilidad.paquete_movimiento
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_exigir_saldo_paquete();
DROP TRIGGER IF EXISTS trg_saldo_paquete ON contabilidad.paquete_alumno;
CREATE CONSTRAINT TRIGGER trg_saldo_paquete AFTER INSERT ON contabilidad.paquete_alumno
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_exigir_saldo_paquete();

SELECT seguridad.fn_auditar_tabla(format('contabilidad.%I', t)::regclass)
  FROM unnest(ARRAY['paquete_alumno', 'paquete_movimiento', 'prepago_sin_horas']) AS t;
