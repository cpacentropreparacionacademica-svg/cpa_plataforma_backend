-- 071_paquetes_por_horas.sql
-- Propósito:
--   Paquetes de horas de un alumno, con vencimiento, y su kardex.
--
--   POR_CONFIRMAR ─ confirmar ─▶ VIGENTE (nace el asiento)
--        │  ▲
--    observar └─ corregir ─ OBSERVADO          ANULADO: desde cualquiera, si no tiene horas tomadas
--
-- Vender y confirmar:
--   * vende caja, administración o el contador; confirma el dinero otra persona. Hasta entonces no
--     hay asiento: ni pasivo, ni ingreso, ni deuda;
--   * mientras tanto sus horas ya se reservan al cerrar clases, y nadie más puede contar con ellas.
--     La clase que las reservó no se confirma antes que el paquete;
--   * lo que cobró un cajero entra a su caja al vender (`caja_paquete`), no al confirmar.
--
-- Cómo se lleva el saldo:
--   * el kardex (`paquete_movimiento`) es la verdad y solo se agrega. Un trigger mantiene los
--     contadores del paquete; nadie más los escribe;
--   * al cerrar la clase los minutos se RESERVAN; al confirmar el contador se CONSUMEN. Así dos
--     clases no gastan la misma hora mientras esperan confirmación, y el asiento sigue naciendo
--     una sola vez. Un CHECK impide que reservado + usado + vencido pase de lo comprado;
--   * cada minuto lleva el valor con que se compró, que se fija al reservarlo: el asiento propuesto
--     y el definitivo son el mismo aunque las clases se confirmen en otro orden. Lo último que se
--     toma se lleva el resto exacto de centavos.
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
  'servicios_educativos.agenda_regla', 'infraestructura.tienda'], 'ACCESS EXCLUSIVE');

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
  queda_a_favor           numeric(12,2) NOT NULL DEFAULT 0 CHECK (queda_a_favor >= 0),
  fecha_venta             date NOT NULL,
  vence                   date,
  estado                  varchar(20) NOT NULL DEFAULT 'POR_CONFIRMAR'
                          CHECK (estado = ANY (ARRAY['POR_CONFIRMAR', 'OBSERVADO', 'VIGENTE', 'ANULADO']::text[])),
  motivo_observado        varchar(200),
  id_tienda               bigint REFERENCES infraestructura.tienda (id_tienda),
  confirmado_por          bigint,
  confirmado_en           timestamptz,
  fecha_contable          date,
  reservados              integer NOT NULL DEFAULT 0 CHECK (reservados >= 0),
  usados                  integer NOT NULL DEFAULT 0 CHECK (usados >= 0),
  vencidos                integer NOT NULL DEFAULT 0 CHECK (vencidos >= 0),
  valor_usado             numeric(12,2) NOT NULL DEFAULT 0,
  valor_reservado         numeric(12,2) NOT NULL DEFAULT 0,
  id_transaccion          bigint REFERENCES contabilidad.transaccion (id_transaccion),
  observacion             varchar(200),
  fecha_registro          timestamptz NOT NULL DEFAULT now(),
  fecha_modificacion      timestamptz,
  version_registro        integer NOT NULL DEFAULT 1,
  id_usuario_creador      bigint,
  id_usuario_modificacion bigint,
  CONSTRAINT ck_paquete_pago CHECK (efectivo + qr + debe = precio + queda_a_favor AND (queda_a_favor = 0 OR debe = 0)),
  CONSTRAINT ck_paquete_referencia CHECK (qr = 0 OR btrim(referencia_qr) <> ''),
  CONSTRAINT ck_paquete_vence CHECK (vence >= fecha_venta),
  CONSTRAINT ck_paquete_minutos CHECK (reservados + usados + vencidos <= minutos),
  CONSTRAINT ck_paquete_valor CHECK (valor_usado BETWEEN 0 AND precio
    AND (usados + vencidos < minutos OR valor_usado = precio) AND (usados + vencidos > 0 OR valor_usado = 0)),
  CONSTRAINT ck_paquete_valor_reservado CHECK (valor_reservado >= 0 AND valor_usado + valor_reservado <= precio
    AND (reservados > 0 OR valor_reservado = 0)
    AND (reservados + usados + vencidos < minutos OR valor_usado + valor_reservado = precio)),
  CONSTRAINT ck_paquete_anulado CHECK (estado <> 'ANULADO' OR reservados + usados + vencidos = 0),
  CONSTRAINT ck_paquete_observado CHECK ((estado = 'OBSERVADO') = (motivo_observado IS NOT NULL)),
  -- Sin confirmar no hay asiento ni horas gastadas. Anulado conserva el que tuvo.
  CONSTRAINT ck_paquete_confirmado CHECK (CASE estado
    WHEN 'VIGENTE' THEN num_nonnulls(confirmado_por, confirmado_en, fecha_contable, id_transaccion) = 4
    WHEN 'ANULADO' THEN num_nonnulls(confirmado_por, confirmado_en, fecha_contable, id_transaccion) IN (0, 4)
    ELSE num_nonnulls(confirmado_por, confirmado_en, fecha_contable, id_transaccion) = 0 AND usados + vencidos = 0 END),
  CONSTRAINT ck_paquete_fecha_contable CHECK (fecha_contable >= fecha_venta)
);
COMMENT ON TABLE contabilidad.paquete_alumno IS
  'Paquete de horas vendido a un alumno. Los contadores y el estado los mantiene su kardex.';
COMMENT ON COLUMN contabilidad.paquete_alumno.id_tienda IS 'La caja donde se cobró. Vacía si quien vendió no cierra caja.';
COMMENT ON COLUMN contabilidad.paquete_alumno.queda_a_favor IS
  'Lo que se pagó por encima del precio y se confirmó dejar a favor del alumno. Nace con el asiento.';
COMMENT ON COLUMN contabilidad.paquete_alumno.valor_reservado IS 'Lo que costaron las horas reservadas: se fija al reservarlas.';
CREATE INDEX IF NOT EXISTS ix_paquete_alumno_pendiente ON contabilidad.paquete_alumno (fecha_venta) WHERE estado IN ('POR_CONFIRMAR', 'OBSERVADO');
CREATE INDEX IF NOT EXISTS ix_paquete_alumno_vendedor ON contabilidad.paquete_alumno (id_usuario_creador, fecha_venta);
CREATE INDEX IF NOT EXISTS ix_paquete_alumno_estudiante ON contabilidad.paquete_alumno (id_estudiante, vence, id_paquete_alumno);
CREATE INDEX IF NOT EXISTS ix_paquete_alumno_transaccion ON contabilidad.paquete_alumno (id_transaccion);

CREATE TABLE IF NOT EXISTS contabilidad.paquete_movimiento (
  id_movimiento      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_paquete_alumno  bigint NOT NULL REFERENCES contabilidad.paquete_alumno (id_paquete_alumno),
  tipo               varchar(20) NOT NULL CHECK (tipo = ANY (ARRAY[
    'COMPRA', 'OBSERVACION', 'CORRECCION', 'CONFIRMACION', 'RESERVA', 'LIBERACION', 'CONSUMO', 'DEVOLUCION', 'VENCIMIENTO',
    'REACTIVACION', 'ANULACION', 'PRORROGA']::text[])),
  minutos            integer NOT NULL CHECK (minutos >= 0),
  valor              numeric(12,2) NOT NULL DEFAULT 0 CHECK (valor >= 0),
  fecha              date NOT NULL,
  id_declaracion     bigint,
  id_transaccion     bigint REFERENCES contabilidad.transaccion (id_transaccion),
  motivo             varchar(200),
  id_usuario         bigint,
  momento            timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT ck_paquete_movimiento_minutos CHECK ((minutos = 0) = (tipo IN ('PRORROGA', 'OBSERVACION', 'CORRECCION', 'CONFIRMACION'))),
  CONSTRAINT ck_paquete_movimiento_motivo CHECK (tipo NOT IN ('OBSERVACION', 'ANULACION') OR btrim(motivo) <> ''),
  CONSTRAINT ck_paquete_movimiento_asiento CHECK (tipo <> 'CONFIRMACION' OR (id_transaccion IS NOT NULL AND id_usuario IS NOT NULL)),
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
  v_tomado record;
  v_admite boolean;
BEGIN
  SELECT * INTO p FROM contabilidad.paquete_alumno WHERE id_paquete_alumno = NEW.id_paquete_alumno FOR UPDATE;
  IF p.estado = 'ANULADO' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_paquete_en_uso',
      MESSAGE = format('El paquete %s está anulado.', p.numero);
  END IF;
  -- Qué se puede hacer en cada estado.
  v_admite := CASE
       WHEN NEW.tipo = 'COMPRA' THEN NOT EXISTS (SELECT 1 FROM contabilidad.paquete_movimiento k WHERE k.id_paquete_alumno = p.id_paquete_alumno)
       WHEN NEW.tipo IN ('CONFIRMACION', 'OBSERVACION') THEN p.estado IN ('POR_CONFIRMAR', 'OBSERVADO')
       WHEN NEW.tipo = 'CORRECCION' THEN p.estado = 'OBSERVADO'
       WHEN NEW.tipo = 'RESERVA' THEN p.estado IN ('POR_CONFIRMAR', 'VIGENTE')
       WHEN NEW.tipo IN ('LIBERACION', 'ANULACION') THEN true
       ELSE p.estado = 'VIGENTE' END;
  IF NOT v_admite THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_paquete_transicion',
      MESSAGE = format('El paquete %s está %s: no admite %s.', p.numero, lower(replace(p.estado, '_', ' ')), lower(NEW.tipo));
  END IF;
  IF NEW.tipo = 'CONFIRMACION' AND (NEW.id_usuario = p.id_usuario_creador OR EXISTS (
       SELECT 1 FROM contabilidad.paquete_movimiento k WHERE k.id_paquete_alumno = p.id_paquete_alumno
          AND k.tipo IN ('COMPRA', 'CORRECCION') AND k.id_usuario = NEW.id_usuario)) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_paquete_separacion',
      MESSAGE = 'Quien vende un paquete no confirma su dinero: tiene que hacerlo otra persona.';
  END IF;

  IF NEW.tipo IN ('RESERVA', 'VENCIMIENTO') THEN
    -- El valor se fija aquí y acompaña a esos minutos hasta que se usen o se suelten.
    NEW.valor := contabilidad.fn_paquete_valor(p.precio, p.minutos, p.reservados + p.usados + p.vencidos, p.valor_usado + p.valor_reservado, m);
  ELSIF NEW.tipo IN ('LIBERACION', 'CONSUMO', 'DEVOLUCION') THEN
    -- Lo que esa declaración tiene en este paquete, entero: reservado, o ya usado si se devuelve.
    SELECT COALESCE(SUM(k.minutos * s.signo), 0) AS minutos, COALESCE(SUM(k.valor * s.signo), 0) AS valor INTO v_tomado
      FROM contabilidad.paquete_movimiento k
      CROSS JOIN LATERAL (SELECT CASE WHEN NEW.tipo = 'DEVOLUCION'
        THEN CASE k.tipo WHEN 'CONSUMO' THEN 1 WHEN 'DEVOLUCION' THEN -1 ELSE 0 END
        ELSE CASE WHEN k.tipo IN ('RESERVA', 'DEVOLUCION') THEN 1 ELSE -1 END END AS signo) s
     WHERE k.id_paquete_alumno = p.id_paquete_alumno AND k.id_declaracion = NEW.id_declaracion;
    IF v_tomado.minutos <> m THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_paquete_transicion',
        MESSAGE = format('Esa clase tiene %s minutos del paquete %s y se quisieron mover %s.', v_tomado.minutos, p.numero, m);
    END IF;
    NEW.valor := v_tomado.valor;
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
    valor_reservado = valor_reservado + CASE WHEN NEW.tipo IN ('RESERVA', 'DEVOLUCION') THEN NEW.valor
                                             WHEN NEW.tipo IN ('LIBERACION', 'CONSUMO') THEN -NEW.valor ELSE 0 END,
    estado = CASE NEW.tipo WHEN 'ANULACION' THEN 'ANULADO' WHEN 'CONFIRMACION' THEN 'VIGENTE' WHEN 'OBSERVACION' THEN 'OBSERVADO'
                           WHEN 'CORRECCION' THEN 'POR_CONFIRMAR' ELSE estado END,
    motivo_observado = CASE WHEN NEW.tipo = 'OBSERVACION' THEN NEW.motivo
                            WHEN NEW.tipo IN ('CONFIRMACION', 'CORRECCION', 'ANULACION') THEN NULL ELSE motivo_observado END,
    id_transaccion = CASE NEW.tipo WHEN 'CONFIRMACION' THEN NEW.id_transaccion ELSE id_transaccion END,
    fecha_contable = CASE NEW.tipo WHEN 'CONFIRMACION' THEN NEW.fecha ELSE fecha_contable END,
    confirmado_por = CASE NEW.tipo WHEN 'CONFIRMACION' THEN NEW.id_usuario ELSE confirmado_por END,
    confirmado_en = CASE NEW.tipo WHEN 'CONFIRMACION' THEN now() ELSE confirmado_en END,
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

-- Lo vendido no cambia; los contadores y el estado, solo desde el kardex; cómo se pagó, mientras está
-- observado; el vencimiento, con una prórroga.
CREATE OR REPLACE FUNCTION contabilidad.fn_proteger_paquete()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_libres text[] := ARRAY['fecha_modificacion', 'version_registro', 'id_usuario_modificacion', 'observacion'];
  c_kardex constant text[] := ARRAY['reservados', 'usados', 'vencidos', 'valor_usado', 'valor_reservado', 'estado', 'motivo_observado',
    'id_transaccion', 'fecha_contable', 'confirmado_por', 'confirmado_en'];
  c_pago constant text[] := ARRAY['efectivo', 'qr', 'referencia_qr', 'debe', 'queda_a_favor'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.estado = 'POR_CONFIRMAR' AND NEW.reservados = 0 THEN RETURN NEW; END IF;
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_paquete_transicion',
      MESSAGE = 'Un paquete se vende por confirmar y sin horas tomadas.';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF pg_trigger_depth() > 1 THEN v_libres := v_libres || c_kardex; END IF;
    IF OLD.estado = 'OBSERVADO' THEN v_libres := v_libres || c_pago; END IF;
    IF OLD.estado = 'VIGENTE' AND (NEW.vence IS NULL OR NEW.vence > OLD.vence) THEN v_libres := v_libres || 'vence'::text; END IF;
    IF to_jsonb(NEW) - v_libres = to_jsonb(OLD) - v_libres THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_auxiliar_derivado',
    MESSAGE = 'Un paquete vendido no se edita ni se borra: se corrige anulándolo.';
END $fn$;
CREATE OR REPLACE TRIGGER trg_proteger_paquete BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.paquete_alumno
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_proteger_paquete();

-- ── Lo que cobra un cajero ───────────────────────────────────────────────────────────────

-- El dinero está en la caja desde que se vende, aunque contabilidad lo confirme otro día. Los números
-- salen de la misma secuencia que los asientos: un cierre de caja guarda unos y otros en la misma lista.
DO $do$
BEGIN
  IF to_regclass('contabilidad.caja_paquete') IS NULL THEN
    EXECUTE format($sql$
      CREATE TABLE contabilidad.caja_paquete (
        id_movimiento     bigint PRIMARY KEY DEFAULT nextval(%L::regclass),
        id_paquete_alumno bigint NOT NULL REFERENCES contabilidad.paquete_alumno (id_paquete_alumno),
        tipo              varchar(10) NOT NULL,
        fecha             date NOT NULL,
        id_cajero         bigint NOT NULL REFERENCES persona.persona (id_persona),
        id_tienda         bigint NOT NULL REFERENCES infraestructura.tienda (id_tienda),
        efectivo          numeric(14,2) NOT NULL,
        qr                numeric(14,2) NOT NULL,
        glosa             varchar(300) NOT NULL,
        id_usuario        bigint,
        fecha_registro    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT ck_caja_paquete_importe CHECK (efectivo + qr <> 0 AND CASE tipo
          WHEN 'COBRO' THEN efectivo >= 0 AND qr >= 0 WHEN 'ANULACION' THEN efectivo <= 0 AND qr <= 0 ELSE false END)
      )$sql$, pg_get_serial_sequence('contabilidad.transaccion', 'id_transaccion'));
  END IF;
END $do$;
COMMENT ON TABLE contabilidad.caja_paquete IS
  'Lo que entra o sale de una caja por un paquete de horas. Solo se agrega: corregir deshace lo anterior y anota lo nuevo.';
CREATE INDEX IF NOT EXISTS ix_caja_paquete_caja ON contabilidad.caja_paquete (id_cajero, fecha, id_tienda);
CREATE INDEX IF NOT EXISTS ix_caja_paquete_paquete ON contabilidad.caja_paquete (id_paquete_alumno);
CREATE OR REPLACE TRIGGER trg_historial_inmutable BEFORE UPDATE OR DELETE ON contabilidad.caja_paquete
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_historial_inmutable();

-- Como una venta de tienda: quien cierra la caja espera a que termine, y la cuenta.
CREATE OR REPLACE FUNCTION contabilidad.fn_caja_turno_de_paquete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  PERFORM contabilidad.fn_caja_turno(NEW.id_cajero, NEW.id_tienda, NEW.fecha, false);
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_caja_turno_paquete AFTER INSERT ON contabilidad.caja_paquete
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_caja_turno_de_paquete();

-- La de la 055 más los paquetes. `id_paquete_alumno` va al final para no mover las demás columnas.
CREATE OR REPLACE VIEW contabilidad.v_movimiento_caja AS
SELECT m.id, m.tipo, m.id_venta, m.fecha, m.fecha_registro, m.glosa, m.efectivo, m.qr, m.moneda, m.cajero, m.id_tienda,
       c.id_cierre,
       (c.id_cierre IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM contabilidad.cierre_caja_movimiento d
          WHERE d.id_cierre = c.id_cierre AND d.id_transaccion = m.id)) AS posterior,
       m.id_paquete_alumno
  FROM (
    SELECT t.id_transaccion AS id, 'COBRO'::text AS tipo, t.id_transaccion AS id_venta, t.fecha_transaccion AS fecha,
           t.fecha_registro, t.glosa, v.monto_efectivo AS efectivo, v.monto_qr AS qr, v.moneda,
           t.id_usuario_creador AS cajero, v.id_tienda, NULL::bigint AS id_paquete_alumno
      FROM contabilidad.transaccion t
      JOIN contabilidad.transaccion_venta v ON v.id_transaccion = t.id_transaccion
     WHERE t.sub_tipo_transaccion = 'VENTA_PRODUCTO_TIENDA'
    UNION ALL
    SELECT r.id_transaccion, 'ANULACION', t.id_transaccion, r.fecha_transaccion,
           r.fecha_registro, r.glosa, -v.monto_efectivo, -v.monto_qr, v.moneda, t.id_usuario_creador, v.id_tienda, NULL
      FROM contabilidad.transaccion t
      JOIN contabilidad.transaccion_venta v ON v.id_transaccion = t.id_transaccion
      JOIN contabilidad.transaccion r ON r.id_transaccion_revertida = t.id_transaccion
       AND LOWER(COALESCE(r.estado_registro, 'activo')) = 'activo'
     WHERE t.sub_tipo_transaccion = 'VENTA_PRODUCTO_TIENDA'
    UNION ALL
    SELECT q.id_movimiento, q.tipo, NULL, q.fecha, q.fecha_registro, q.glosa, q.efectivo, q.qr, 'BOB'::varchar(3), q.id_cajero, q.id_tienda,
           q.id_paquete_alumno
      FROM contabilidad.caja_paquete q) m
  LEFT JOIN contabilidad.cierre_caja c
    ON c.id_cajero = m.cajero AND c.id_tienda = m.id_tienda AND c.fecha = m.fecha AND c.estado <> 'REABIERTO';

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
  FROM unnest(ARRAY['paquete_alumno', 'paquete_movimiento', 'caja_paquete', 'prepago_sin_horas']) AS t;
