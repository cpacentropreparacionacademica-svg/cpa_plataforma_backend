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
--   * efectivo + QR + paquete + debe + descuento = precio, por alumno y al centavo;
--   * cada corrección es una versión nueva; las anteriores quedan completas;
--   * quien declaró no confirma, y lo confirmado solo vuelve atrás si su asiento se anuló;
--   * una cita tiene una sola declaración viva, y una referencia de QR un solo documento;
--   * una clase del calendario no se cobra además por el parte de clases.
--
-- Datos: las faltas y cancelaciones tardías con cargo que ya existían reciben su declaración
-- (el cargo entero como deuda). Las clases cerradas antes de esta migración pasan a OBSERVADA con
-- su explicación: nadie comprobó que lo enviado cuadrara, y adivinarlo sería inventar un cobro.
-- Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.cita', 'servicios_educativos.cita_estudiante',
  'contabilidad.transaccion', 'contabilidad.transaccion_venta', 'contabilidad.paquete_movimiento',
  'persona.persona_estudiante', 'persona.persona_tutor'], 'SHARE ROW EXCLUSIVE');

CREATE TABLE IF NOT EXISTS contabilidad.referencia_qr (
  referencia     varchar(80) PRIMARY KEY,
  documento      varchar(20) NOT NULL,
  fecha_registro timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE contabilidad.referencia_qr IS
  'Un pago por QR respalda un solo documento vigente. Se guarda en mayúsculas y sin separadores; al anular se libera.';
CREATE INDEX IF NOT EXISTS ix_referencia_qr_documento ON contabilidad.referencia_qr (documento);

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
  CONSTRAINT ck_declaracion_observada CHECK ((estado = 'OBSERVADA') = (observacion IS NOT NULL))
);
COMMENT ON TABLE contabilidad.declaracion_cobro IS
  'Lo cobrado en una clase según el tutor, hasta que contabilidad lo confirma. Es una propuesta: no es un asiento.';
COMMENT ON COLUMN contabilidad.declaracion_cobro.efectivo_recibido IS 'Lo que contó contabilidad. Nulo: todavía no se contó.';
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
  debe             numeric(12,2) NOT NULL CHECK (debe >= 0),
  descuento        numeric(12,2) NOT NULL CHECK (descuento >= 0),
  descuento_motivo varchar(200),
  descuento_por    bigint,
  PRIMARY KEY (id_declaracion, version, id_estudiante),
  CONSTRAINT ck_declaracion_cuadra CHECK (efectivo + qr + valor_paquete + debe + descuento = precio),
  CONSTRAINT ck_declaracion_referencia CHECK (qr = 0 OR btrim(referencia_qr) <> ''),
  CONSTRAINT ck_declaracion_minutos CHECK (minutos_paquete > 0 OR valor_paquete = 0),
  CONSTRAINT ck_declaracion_descuento CHECK (descuento = 0 OR (btrim(descuento_motivo) <> '' AND descuento_por IS NOT NULL))
);
COMMENT ON TABLE contabilidad.declaracion_alumno IS 'Lo declarado por alumno en cada versión. No se edita: se agrega otra versión.';
COMMENT ON COLUMN contabilidad.declaracion_alumno.precio IS 'Lo que corresponde cobrar: el precio de la clase, o el cargo si faltó o canceló tarde.';
CREATE INDEX IF NOT EXISTS ix_declaracion_alumno_estudiante ON contabilidad.declaracion_alumno (id_estudiante);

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
      CASE v_tipo WHEN 'OBSERVADA' THEN NEW.observacion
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

-- Una clase del calendario se cobra por su declaración. Sin esto, el parte la cobraría otra vez.
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_clase_sin_declaracion()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_numero text;
BEGIN
  SELECT c.numero INTO v_numero FROM servicios_educativos.cita c WHERE c.id_clase = NEW.id_clase_por_hora;
  IF FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_clase_se_declara', COLUMN = 'id_clase_por_hora',
      MESSAGE = format('La clase %s se agendó en el calendario: se cobra al confirmar lo que declaró el tutor.', v_numero);
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_clase_sin_declaracion BEFORE INSERT ON contabilidad.transaccion_venta
  FOR EACH ROW WHEN (NEW.id_clase_por_hora IS NOT NULL) EXECUTE FUNCTION contabilidad.fn_exigir_clase_sin_declaracion();

SELECT seguridad.fn_auditar_tabla(format('contabilidad.%I', t)::regclass)
  FROM unnest(ARRAY['referencia_qr', 'declaracion_cobro', 'declaracion_alumno', 'declaracion_evento']) AS t;

-- ── Lo que ya había ──────────────────────────────────────────────────────────────────────

SELECT servicios_educativos.fn_agenda_turno();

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
