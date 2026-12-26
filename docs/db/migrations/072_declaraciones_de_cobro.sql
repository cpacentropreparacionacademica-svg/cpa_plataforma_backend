-- 072_declaraciones_de_cobro.sql
-- Propósito:
--   Lo que el tutor declara haber cobrado al cerrar una clase y lo que el contador hace con ello.
--
--   POR_CONFIRMAR ─ confirmar ─▶ CONFIRMADA (nace el asiento)
--        │  ▲                        │
--     observar └─ corregir ─ OBSERVADA    anular el asiento la devuelve a POR_CONFIRMAR
--   RETIRADA: se deshizo la cancelación que la originó. Conserva su número.
--
-- Qué garantiza la base:
--   * efectivo + QR + paquete + saldo a favor + debe + descuento = precio, por alumno y al centavo. Si
--     pagó de más, la diferencia está escrita en `queda_a_favor`: nadie la deduce;
--   * cada corrección es una versión nueva; las anteriores quedan completas;
--   * quien declaró no confirma, y lo confirmado solo vuelve atrás si su asiento se anuló;
--   * una cita tiene una sola declaración viva;
--   * un pago por QR se puede repartir entre varios documentos (dos hermanos, una clase y un paquete),
--     y la suma de sus partes nunca pasa de lo que se pagó.
-- Que una clase del calendario no se cobre además por el parte lo garantiza la 064: la declaración
-- no crea ventas, así que nadie necesita saltarse esa regla.
--
-- Datos: las faltas y cancelaciones tardías con cargo que ya existían reciben su declaración
-- (el cargo entero como deuda). Las clases cerradas antes de esta migración pasan a OBSERVADA con
-- su explicación: nadie comprobó que lo enviado cuadrara, y adivinarlo sería inventar un cobro.
-- Idempotente.

-- Las tablas y el turno de la agenda, juntos o nada: esperar uno con el otro tomado interbloquea
-- con quien escribe una clase mientras se migra.
DO $do$
DECLARE
  v_limite constant timestamptz := clock_timestamp() + interval '40 seconds';
BEGIN
  LOOP
    BEGIN
      PERFORM infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.cita', 'servicios_educativos.cita_estudiante',
  'contabilidad.transaccion', 'contabilidad.transaccion_venta', 'contabilidad.paquete_movimiento',
  'persona.persona_estudiante', 'persona.persona_tutor'], 'SHARE ROW EXCLUSIVE');
      IF pg_try_advisory_xact_lock(6001, 1) THEN EXIT; END IF;
      RAISE EXCEPTION USING ERRCODE = '55P03', MESSAGE = 'La agenda está ocupada.';
    EXCEPTION WHEN lock_not_available THEN
      IF clock_timestamp() > v_limite THEN RAISE; END IF;
    END;
    PERFORM pg_sleep(0.05 + random() * 0.2);
  END LOOP;
END $do$;

-- ── Pagos por QR ─────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS contabilidad.pago_qr (
  referencia         varchar(80) PRIMARY KEY,
  monto              numeric(12,2) NOT NULL CHECK (monto > 0),
  monto_escrito      boolean NOT NULL DEFAULT false,
  corregido_por      bigint,
  corregido_en       timestamptz,
  motivo_correccion  varchar(200),
  fecha_registro     timestamptz NOT NULL DEFAULT now(),
  id_usuario_creador bigint,
  CONSTRAINT ck_pago_qr_correccion CHECK (num_nonnulls(corregido_por, corregido_en, motivo_correccion) IN (0, 3))
);
COMMENT ON TABLE contabilidad.pago_qr IS
  'Un pago por QR y cuánto fue. La referencia se guarda en mayúsculas y sin separadores. Sin documentos vigentes, desaparece.';
COMMENT ON COLUMN contabilidad.pago_qr.monto_escrito IS
  'Alguien escribió el total del pago. Si no, es lo que suman sus partes y el pago está agotado.';

CREATE TABLE IF NOT EXISTS contabilidad.pago_qr_parte (
  referencia     varchar(80) NOT NULL REFERENCES contabilidad.pago_qr (referencia),
  documento      varchar(20) NOT NULL,
  importe        numeric(12,2) NOT NULL CHECK (importe > 0),
  fecha_registro timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (referencia, documento)
);
COMMENT ON TABLE contabilidad.pago_qr_parte IS
  'Qué parte de un pago por QR usa cada documento vigente: declaración, paquete o recibo. Al anularlo se suelta.';
CREATE INDEX IF NOT EXISTS ix_pago_qr_parte_documento ON contabilidad.pago_qr_parte (documento);

-- La fila del pago hace de turno: dos documentos que lo usan a la vez se esperan, y el segundo cuenta al primero.
CREATE OR REPLACE FUNCTION contabilidad.fn_pago_qr_alcanza()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_monto numeric;
  v_partes numeric;
BEGIN
  IF TG_TABLE_NAME = 'pago_qr' THEN
    v_monto := NEW.monto;
    SELECT COALESCE(SUM(p.importe), 0) INTO v_partes FROM contabilidad.pago_qr_parte p WHERE p.referencia = NEW.referencia;
  ELSE
    SELECT q.monto INTO v_monto FROM contabilidad.pago_qr q WHERE q.referencia = NEW.referencia FOR UPDATE;
    SELECT COALESCE(SUM(p.importe), 0) + NEW.importe INTO v_partes FROM contabilidad.pago_qr_parte p
     WHERE p.referencia = NEW.referencia AND p.documento <> NEW.documento;
  END IF;
  IF v_partes > v_monto THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_pago_qr_alcanza',
      MESSAGE = format('Ese pago por QR fue de Bs %s y se quisieron usar Bs %s.', v_monto, v_partes);
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_pago_qr_alcanza BEFORE UPDATE ON contabilidad.pago_qr
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_pago_qr_alcanza();
CREATE OR REPLACE TRIGGER trg_pago_qr_alcanza BEFORE INSERT OR UPDATE ON contabilidad.pago_qr_parte
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_pago_qr_alcanza();

-- ── Declaraciones ────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS contabilidad.declaracion_cobro (
  id_declaracion          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero                  varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^DC-[0-9]{4}-[0-9]{4,}$'),
  id_cita                 bigint NOT NULL REFERENCES servicios_educativos.cita (id_cita),
  id_tutor                bigint NOT NULL REFERENCES persona.persona_tutor (id_tutor),
  origen                  varchar(20) NOT NULL CHECK (origen = ANY (ARRAY['CLASE', 'FALTA', 'CANCELACION_TARDIA']::text[])),
  fecha                   date NOT NULL,
  estado                  varchar(20) NOT NULL DEFAULT 'POR_CONFIRMAR'
                          CHECK (estado = ANY (ARRAY['POR_CONFIRMAR', 'OBSERVADA', 'CONFIRMADA', 'RETIRADA']::text[])),
  version                 integer NOT NULL DEFAULT 1 CHECK (version > 0),
  declarada_por           bigint NOT NULL,
  declarada_motivo        varchar(200),
  observacion             varchar(200),
  efectivo_recibido       numeric(12,2) CHECK (efectivo_recibido >= 0),
  qr_recibido             numeric(12,2) CHECK (qr_recibido >= 0),
  contada_por             bigint,
  motivo_diferencia       varchar(200),
  confirmada_por          bigint,
  confirmada_en           timestamptz,
  fecha_contable          date,
  id_transaccion          bigint REFERENCES contabilidad.transaccion (id_transaccion),
  fecha_registro          timestamptz NOT NULL DEFAULT now(),
  fecha_modificacion      timestamptz,
  version_registro        integer NOT NULL DEFAULT 1,
  id_usuario_creador      bigint,
  id_usuario_modificacion bigint,
  CONSTRAINT ck_declaracion_contada CHECK (num_nonnulls(efectivo_recibido, qr_recibido, contada_por) IN (0, 3)),
  CONSTRAINT ck_declaracion_confirmada CHECK (CASE WHEN estado = 'CONFIRMADA'
    THEN num_nonnulls(confirmada_por, confirmada_en, fecha_contable, efectivo_recibido) = 4 AND confirmada_por <> declarada_por
    ELSE num_nonnulls(confirmada_por, confirmada_en, fecha_contable, id_transaccion) = 0 END),
  CONSTRAINT ck_declaracion_diferencia CHECK (motivo_diferencia IS NULL OR (estado = 'CONFIRMADA' AND length(btrim(motivo_diferencia)) >= 3)),
  CONSTRAINT ck_declaracion_observada CHECK ((estado = 'OBSERVADA') = (observacion IS NOT NULL))
);
COMMENT ON TABLE contabilidad.declaracion_cobro IS
  'Lo cobrado en una clase según el tutor, hasta que contabilidad lo confirma. Es una propuesta: no es un asiento.';
COMMENT ON COLUMN contabilidad.declaracion_cobro.efectivo_recibido IS 'Lo que contó contabilidad. Nulo: todavía no se contó.';
COMMENT ON COLUMN contabilidad.declaracion_cobro.motivo_diferencia IS 'Por qué se confirmó con más o menos efectivo del declarado.';
COMMENT ON COLUMN contabilidad.declaracion_cobro.id_transaccion IS 'Vacío en una confirmada: no había importe que asentar.';
CREATE UNIQUE INDEX IF NOT EXISTS ux_declaracion_por_cita ON contabilidad.declaracion_cobro (id_cita) WHERE estado <> 'RETIRADA';
CREATE UNIQUE INDEX IF NOT EXISTS ux_declaracion_transaccion ON contabilidad.declaracion_cobro (id_transaccion);
CREATE INDEX IF NOT EXISTS ix_declaracion_estado_fecha ON contabilidad.declaracion_cobro (estado, fecha, id_declaracion);
CREATE INDEX IF NOT EXISTS ix_declaracion_tutor ON contabilidad.declaracion_cobro (id_tutor, fecha);

CREATE TABLE IF NOT EXISTS contabilidad.declaracion_alumno (
  id_declaracion   bigint NOT NULL REFERENCES contabilidad.declaracion_cobro (id_declaracion),
  version          integer NOT NULL,
  id_estudiante    bigint NOT NULL REFERENCES persona.persona_estudiante (id_persona),
  falta            boolean NOT NULL,
  precio           numeric(12,2) NOT NULL CHECK (precio >= 0),
  efectivo         numeric(12,2) NOT NULL CHECK (efectivo >= 0),
  qr               numeric(12,2) NOT NULL CHECK (qr >= 0),
  referencia_qr    varchar(80),
  minutos_paquete  integer NOT NULL CHECK (minutos_paquete >= 0),
  valor_paquete    numeric(12,2) NOT NULL CHECK (valor_paquete >= 0),
  saldo_a_favor    numeric(12,2) NOT NULL DEFAULT 0 CHECK (saldo_a_favor >= 0),
  debe             numeric(12,2) NOT NULL CHECK (debe >= 0),
  queda_a_favor    numeric(12,2) NOT NULL DEFAULT 0 CHECK (queda_a_favor >= 0),
  descuento        numeric(12,2) NOT NULL CHECK (descuento >= 0),
  descuento_motivo varchar(200),
  descuento_por    bigint,
  PRIMARY KEY (id_declaracion, version, id_estudiante),
  CONSTRAINT ck_declaracion_cuadra CHECK (efectivo + qr + valor_paquete + saldo_a_favor + debe + descuento = precio + queda_a_favor),
  CONSTRAINT ck_declaracion_queda_a_favor CHECK (
    queda_a_favor = 0 OR (queda_a_favor <= efectivo + qr AND debe = 0 AND saldo_a_favor = 0)),
  CONSTRAINT ck_declaracion_referencia CHECK (qr = 0 OR btrim(referencia_qr) <> ''),
  CONSTRAINT ck_declaracion_minutos CHECK (minutos_paquete > 0 OR valor_paquete = 0),
  CONSTRAINT ck_declaracion_descuento CHECK (descuento = 0 OR (btrim(descuento_motivo) <> '' AND descuento_por IS NOT NULL))
);
COMMENT ON TABLE contabilidad.declaracion_alumno IS 'Lo declarado por alumno en cada versión. No se edita: se agrega otra versión.';
COMMENT ON COLUMN contabilidad.declaracion_alumno.precio IS 'Lo que corresponde cobrar: el precio de la clase, o el cargo si faltó o canceló tarde.';
COMMENT ON COLUMN contabilidad.declaracion_alumno.saldo_a_favor IS
  'Lo que se paga con dinero que el alumno ya tenía a favor. Queda apartado mientras la declaración espera.';
COMMENT ON COLUMN contabilidad.declaracion_alumno.queda_a_favor IS
  'Lo que pagó por encima de lo que correspondía y se confirmó dejar a su favor. Existe como saldo al confirmar.';
CREATE INDEX IF NOT EXISTS ix_declaracion_alumno_estudiante ON contabilidad.declaracion_alumno (id_estudiante);
CREATE INDEX IF NOT EXISTS ix_declaracion_alumno_a_favor ON contabilidad.declaracion_alumno (id_estudiante) WHERE saldo_a_favor > 0;

-- El dinero a favor de un alumno, documento por documento. `en_deuda`: quedó en su cuenta por cobrar.
CREATE OR REPLACE FUNCTION contabilidad.fn_partidas_a_favor(p_estudiante bigint)
RETURNS TABLE (id_partida bigint, fecha date, id_transaccion bigint, importe numeric, disponible numeric, en_deuda boolean)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT p.id_partida, p.fecha, p.id_transaccion, abs(p.importe), abs(p.saldo), p.entidad_tipo = 'ESTUDIANTE_CXC'
    FROM contabilidad.partida_abierta p
   WHERE p.id_estudiante = p_estudiante
     AND ((p.entidad_tipo = 'ESTUDIANTE_A_FAVOR' AND p.saldo > 0) OR (p.entidad_tipo = 'ESTUDIANTE_CXC' AND p.saldo < 0))
$fn$;

-- De qué partidas saldría un importe. Primero la más reciente que ya existía ese día: las anteriores
-- sirven también para las clases más viejas que todavía esperan. La usan la propuesta y el asiento.
CREATE OR REPLACE FUNCTION contabilidad.fn_elegir_saldo_a_favor(p_estudiante bigint, p_fecha date, p_importe numeric)
RETURNS TABLE (id_partida bigint, importe numeric, en_deuda boolean) LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT x.id_partida, LEAST(x.disponible, p_importe - x.antes), x.en_deuda
    FROM (SELECT p.*, COALESCE(SUM(p.disponible) OVER (ORDER BY p.fecha DESC, p.id_partida DESC
                   ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS antes
            FROM contabilidad.fn_partidas_a_favor(p_estudiante) p WHERE p.fecha <= p_fecha) x
   WHERE x.antes < p_importe
$fn$;

-- Lo que un alumno puede usar de su saldo a favor en esa fecha: lo que ya tenía ese día menos lo que
-- apartaron las clases sin confirmar, salvo la que se está cerrando o corrigiendo.
-- Sale de su cuenta de pasivo y de lo que un asiento manual haya dejado de más en su cuenta por cobrar.
CREATE OR REPLACE FUNCTION contabilidad.fn_saldo_a_favor(p_estudiante bigint, p_fecha date, p_cita bigint DEFAULT NULL)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT GREATEST(
    COALESCE((SELECT SUM(p.disponible) FROM contabilidad.fn_partidas_a_favor(p_estudiante) p WHERE p.fecha <= p_fecha), 0)
    - COALESCE((SELECT SUM(a.saldo_a_favor) FROM contabilidad.declaracion_alumno a
                  JOIN contabilidad.declaracion_cobro d USING (id_declaracion, version)
                 WHERE a.id_estudiante = p_estudiante AND a.saldo_a_favor > 0 AND d.estado IN ('POR_CONFIRMAR', 'OBSERVADA')
                   AND d.id_cita IS DISTINCT FROM p_cita), 0), 0)::numeric(12,2)
$fn$;

CREATE TABLE IF NOT EXISTS contabilidad.declaracion_evento (
  id_evento      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_declaracion bigint NOT NULL REFERENCES contabilidad.declaracion_cobro (id_declaracion),
  tipo           varchar(20) NOT NULL CHECK (tipo = ANY (ARRAY[
    'DECLARADA', 'CORREGIDA', 'CONTADA', 'OBSERVADA', 'CONFIRMADA', 'DEVUELTA', 'RETIRADA']::text[])),
  version        integer NOT NULL,
  momento        timestamptz NOT NULL DEFAULT clock_timestamp(),
  id_usuario     bigint,
  motivo         varchar(300),
  efectivo_recibido numeric(12,2),
  qr_recibido    numeric(12,2),
  id_transaccion bigint REFERENCES contabilidad.transaccion (id_transaccion)
);
COMMENT ON TABLE contabilidad.declaracion_evento IS 'Historial de cada declaración. Lo escribe un trigger; solo se agrega.';
CREATE INDEX IF NOT EXISTS ix_declaracion_evento ON contabilidad.declaracion_evento (id_declaracion, id_evento);

DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_paquete_movimiento_declaracion') THEN
    ALTER TABLE contabilidad.paquete_movimiento ADD CONSTRAINT fk_paquete_movimiento_declaracion
      FOREIGN KEY (id_declaracion) REFERENCES contabilidad.declaracion_cobro (id_declaracion);
  END IF;
END $do$;

CREATE OR REPLACE FUNCTION contabilidad.fn_declaracion_antes()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_historial_inmutable',
      MESSAGE = 'Una declaración de cobro no se borra.';
  END IF;
  NEW.version_registro := OLD.version_registro + 1;
  NEW.fecha_modificacion := now();
  IF (NEW.numero, NEW.id_cita, NEW.fecha, NEW.id_tutor) IS DISTINCT FROM (OLD.numero, OLD.id_cita, OLD.fecha, OLD.id_tutor)
     OR NEW.version NOT IN (OLD.version, OLD.version + 1) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_declaracion_transicion',
      MESSAGE = 'El número, la clase y la fecha de una declaración no cambian.';
  END IF;
  IF (OLD.estado, NEW.estado) NOT IN (
       ('POR_CONFIRMAR', 'POR_CONFIRMAR'), ('POR_CONFIRMAR', 'OBSERVADA'), ('POR_CONFIRMAR', 'CONFIRMADA'), ('POR_CONFIRMAR', 'RETIRADA'),
       ('OBSERVADA', 'OBSERVADA'), ('OBSERVADA', 'POR_CONFIRMAR'), ('OBSERVADA', 'CONFIRMADA'), ('OBSERVADA', 'RETIRADA'),
       ('CONFIRMADA', 'POR_CONFIRMAR'))
     OR (OLD.estado = 'CONFIRMADA' AND OLD.id_transaccion IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = OLD.id_transaccion)) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_declaracion_transicion',
      MESSAGE = CASE WHEN OLD.estado = 'CONFIRMADA' THEN 'Lo confirmado solo vuelve atrás anulando su asiento.'
                     ELSE format('Una declaración %s no puede pasar a %s.', lower(replace(OLD.estado, '_', ' ')), lower(replace(NEW.estado, '_', ' '))) END;
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_declaracion_antes BEFORE UPDATE OR DELETE ON contabilidad.declaracion_cobro
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_declaracion_antes();

CREATE OR REPLACE FUNCTION contabilidad.fn_declaracion_evento()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_tipo text := CASE
    WHEN TG_OP = 'INSERT' THEN 'DECLARADA'
    WHEN NEW.version > OLD.version THEN 'CORREGIDA'
    WHEN OLD.estado = 'CONFIRMADA' THEN 'DEVUELTA'
    WHEN NEW.estado = 'OBSERVADA' AND (OLD.estado, OLD.observacion) IS DISTINCT FROM (NEW.estado, NEW.observacion) THEN 'OBSERVADA'
    WHEN NEW.estado <> OLD.estado THEN NEW.estado
    WHEN (NEW.efectivo_recibido, NEW.qr_recibido) IS DISTINCT FROM (OLD.efectivo_recibido, OLD.qr_recibido) THEN 'CONTADA' END;
BEGIN
  IF v_tipo IS NOT NULL THEN
    INSERT INTO contabilidad.declaracion_evento
      (id_declaracion, tipo, version, id_usuario, motivo, efectivo_recibido, qr_recibido, id_transaccion)
    VALUES (NEW.id_declaracion, v_tipo, NEW.version, COALESCE(NEW.id_usuario_modificacion, NEW.id_usuario_creador),
      CASE v_tipo WHEN 'OBSERVADA' THEN NEW.observacion WHEN 'CONFIRMADA' THEN NEW.motivo_diferencia
                  WHEN 'DEVUELTA' THEN left(NULLIF(current_setting('cpa.motivo', true), ''), 300)
                  WHEN 'DECLARADA' THEN NEW.declarada_motivo WHEN 'CORREGIDA' THEN NEW.declarada_motivo END,
      NEW.efectivo_recibido, NEW.qr_recibido, CASE v_tipo WHEN 'DEVUELTA' THEN OLD.id_transaccion ELSE NEW.id_transaccion END);
  END IF;
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_declaracion_evento AFTER INSERT OR UPDATE ON contabilidad.declaracion_cobro
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_declaracion_evento();

CREATE OR REPLACE TRIGGER trg_historial_inmutable BEFORE UPDATE OR DELETE ON contabilidad.declaracion_alumno
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_historial_inmutable();
CREATE OR REPLACE TRIGGER trg_historial_inmutable BEFORE UPDATE OR DELETE ON contabilidad.declaracion_evento
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_historial_inmutable();

SELECT seguridad.fn_auditar_tabla(format('contabilidad.%I', t)::regclass)
  FROM unnest(ARRAY['pago_qr', 'pago_qr_parte', 'declaracion_cobro', 'declaracion_alumno', 'declaracion_evento']) AS t;

-- Se confirma lo contado: el QR tiene que ser el declarado, porque es lo que entra al banco en el
-- asiento, y si el efectivo no coincide queda escrito por qué.
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_contado()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_efectivo numeric;
  v_qr numeric;
BEGIN
  SELECT COALESCE(SUM(a.efectivo), 0), COALESCE(SUM(a.qr), 0) INTO v_efectivo, v_qr
    FROM contabilidad.declaracion_alumno a WHERE a.id_declaracion = NEW.id_declaracion AND a.version = NEW.version;
  IF NEW.qr_recibido <> v_qr THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_declaracion_qr',
      MESSAGE = format('Se declararon Bs %s por QR y se contaron Bs %s: la declaración no se confirma.', v_qr, NEW.qr_recibido);
  END IF;
  IF NEW.efectivo_recibido <> v_efectivo AND NEW.motivo_diferencia IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_declaracion_motivo_diferencia',
      MESSAGE = format('Se declararon Bs %s en efectivo y se contaron Bs %s: escribe por qué.', v_efectivo, NEW.efectivo_recibido);
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_declaracion_contado BEFORE UPDATE ON contabilidad.declaracion_cobro
  FOR EACH ROW WHEN (NEW.estado = 'CONFIRMADA' AND OLD.estado IS DISTINCT FROM NEW.estado)
  EXECUTE FUNCTION contabilidad.fn_exigir_contado();

-- Clase cerrada y declaración van juntas o no va ninguna. Protege también mientras se actualiza el
-- servidor: la versión anterior cerraba sin declarar, y aquí se le rechaza en vez de perderse.
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_declaracion()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM servicios_educativos.cita c
              WHERE c.id_cita = NEW.id_cita AND c.estado_registro = 'Activo'
                AND (c.estado IN ('POR_CONFIRMAR', 'CONFIRMADA')
                     OR ((c.estado = 'NO_ASISTIO' OR (c.estado = 'CANCELADA' AND c.cancelacion_fuera_de_plazo))
                         AND EXISTS (SELECT 1 FROM servicios_educativos.cita_estudiante e
                                      WHERE e.id_cita = c.id_cita AND e.estado <> 'RETIRADO' AND e.cargo IS NOT NULL)))
                AND NOT EXISTS (SELECT 1 FROM contabilidad.declaracion_cobro d WHERE d.id_cita = c.id_cita AND d.estado <> 'RETIRADA')) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_clase_sin_declaracion',
      MESSAGE = 'La clase no se cerró porque falta su declaración de cobro. Actualiza la página y vuelve a intentarlo.';
  END IF;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_exigir_declaracion ON servicios_educativos.cita;
CREATE CONSTRAINT TRIGGER trg_exigir_declaracion AFTER UPDATE ON servicios_educativos.cita
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.estado IS DISTINCT FROM OLD.estado)
  EXECUTE FUNCTION contabilidad.fn_exigir_declaracion();

-- Clases cerradas antes de tener declaración que el tutor todavía no reenvió, con el día en que empezaron.
CREATE OR REPLACE VIEW contabilidad.v_clase_sin_declarar AS
SELECT c.id_cita, c.numero, c.id_tutor, COALESCE(k.hora_llegada, c.inicio)::date AS fecha
  FROM servicios_educativos.cita c LEFT JOIN servicios_educativos.clase_por_hora k USING (id_clase)
 WHERE c.estado = 'OBSERVADA' AND c.estado_registro = 'Activo'
   AND NOT EXISTS (SELECT 1 FROM contabilidad.declaracion_cobro d WHERE d.id_cita = c.id_cita AND d.estado <> 'RETIRADA');

-- ── Lo que ya había ──────────────────────────────────────────────────────────────────────

INSERT INTO contabilidad.declaracion_cobro (numero, id_cita, id_tutor, origen, fecha, declarada_por, declarada_motivo, id_usuario_creador)
SELECT infraestructura.fn_siguiente_numero('DC', c.inicio::date), c.id_cita, c.id_tutor,
       CASE c.estado WHEN 'NO_ASISTIO' THEN 'FALTA' ELSE 'CANCELACION_TARDIA' END, c.inicio::date, c.persona, c.cerrada_motivo, c.persona
  FROM (SELECT x.*, COALESCE(x.cerrada_por, x.id_usuario_modificacion, x.id_usuario_creador, 0) AS persona
          FROM servicios_educativos.cita x
         WHERE x.estado_registro = 'Activo' AND (x.estado = 'NO_ASISTIO' OR (x.estado = 'CANCELADA' AND x.cancelacion_fuera_de_plazo))
           AND EXISTS (SELECT 1 FROM servicios_educativos.cita_estudiante e
                        WHERE e.id_cita = x.id_cita AND e.estado <> 'RETIRADO' AND e.cargo IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM contabilidad.declaracion_cobro d WHERE d.id_cita = x.id_cita)
         ORDER BY x.inicio, x.id_cita) c;

INSERT INTO contabilidad.declaracion_alumno
  (id_declaracion, version, id_estudiante, falta, precio, efectivo, qr, minutos_paquete, valor_paquete, debe, descuento)
SELECT d.id_declaracion, 1, e.id_estudiante, true, e.cargo, 0, 0, 0, 0, e.cargo, 0
  FROM contabilidad.declaracion_cobro d JOIN servicios_educativos.cita_estudiante e USING (id_cita)
 WHERE d.version = 1 AND e.estado <> 'RETIRADO' AND e.cargo IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM contabilidad.declaracion_alumno a WHERE a.id_declaracion = d.id_declaracion);

UPDATE servicios_educativos.cita c
   SET estado = 'OBSERVADA', observacion = 'Se cerró antes de activar los cobros: revisa lo cobrado y vuelve a enviarlo.'
 WHERE c.estado = 'POR_CONFIRMAR' AND c.estado_registro = 'Activo'
   AND NOT EXISTS (SELECT 1 FROM contabilidad.declaracion_cobro d WHERE d.id_cita = c.id_cita);
