-- 106_cobro_unico.sql
-- Propósito:
--   Un solo cobro para todo lo que se paga en ventanilla (`CB-`): deudas, anticipos, una clase por
--   adelantado, paquetes, productos y deudas castigadas, con efectivo, QR y saldo a favor a la vez. Y
--   dos documentos que bajan una deuda sin que entre dinero: la rebaja (`RB-`) y el castigo (`CD-`).
--
-- Reglas que cuida la base:
--   * Se cobra ya y se revisa después. Nada se asienta hasta el check de contabilidad, que lo da otra
--     persona. Los estados solo avanzan por donde está escrito abajo.
--   * No se edita: corregir agrega una versión con todos sus renglones. Lo anterior queda.
--   * Lo pagado es igual a lo cobrado. El vuelto no entra a la caja ni es ingreso.
--   * Un paquete vendido dentro de un cobro se confirma, observa, corrige y anula con ese cobro.
--   * El asiento de estos documentos no se revierte sin anular el documento.
--   * Una deuda se castiga entre dos personas: una propone y otra aprueba.
--
-- Datos: solo agrega. Los paquetes y movimientos de caja que ya existen no cambian. Idempotente.

DO $do$
DECLARE
  v_limite constant timestamptz := clock_timestamp() + interval '40 seconds';
BEGIN
  LOOP
    BEGIN
      PERFORM infraestructura.fn_bloquear_para_migrar(ARRAY['infraestructura.tienda', 'inventario.bien',
        'persona.persona_estudiante', 'servicios_educativos.cita', 'contabilidad.paquete_alumno', 'contabilidad.caja_paquete',
        'contabilidad.configuracion_cuenta_operativa', 'contabilidad.transaccion', 'contabilidad.partida_abierta'], 'ACCESS EXCLUSIVE');
      IF pg_try_advisory_xact_lock(6001, 1) THEN EXIT; END IF;
      RAISE EXCEPTION USING ERRCODE = '55P03', MESSAGE = 'La agenda está ocupada.';
    EXCEPTION WHEN lock_not_available THEN
      IF clock_timestamp() > v_limite THEN RAISE; END IF;
    END;
    PERFORM pg_sleep(0.05 + random() * 0.2);
  END LOOP;
END $do$;

-- El documento cuyo asiento se está escribiendo: lo que él mismo apartó no lo frena.
CREATE OR REPLACE FUNCTION contabilidad.fn_documento_en_curso()
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT COALESCE(current_setting('cpa.documento_en_curso', true), '')
$fn$;

-- ── El castigo ───────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS contabilidad.castigo_deuda (
  id_castigo         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero             varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^CD-[0-9]{4}-[0-9]{4,}$'),
  id_estudiante      bigint NOT NULL REFERENCES persona.persona_estudiante (id_persona),
  fecha              date NOT NULL,
  importe            numeric(12,2) NOT NULL CHECK (importe > 0),
  motivo             varchar(200) NOT NULL CHECK (length(btrim(motivo)) >= 3),
  estado             varchar(12) NOT NULL DEFAULT 'PROPUESTO' CHECK (estado IN ('PROPUESTO', 'APROBADO', 'RECHAZADO', 'ANULADO')),
  resuelto_por       bigint,
  resuelto_en        timestamptz,
  resuelto_motivo    varchar(200),
  id_transaccion     bigint UNIQUE REFERENCES contabilidad.transaccion (id_transaccion),
  motivo_anulacion   varchar(200),
  fecha_registro     timestamptz NOT NULL DEFAULT now(),
  fecha_modificacion timestamptz,
  version_registro   integer NOT NULL DEFAULT 1,
  id_usuario_creador bigint NOT NULL,
  id_usuario_modificacion bigint,
  CONSTRAINT ck_castigo_resuelto CHECK ((estado = 'PROPUESTO') = (num_nonnulls(resuelto_por, resuelto_en) = 0)),
  CONSTRAINT ck_castigo_separacion CHECK (resuelto_por <> id_usuario_creador AND resuelto_por <> id_estudiante AND id_usuario_creador <> id_estudiante),
  CONSTRAINT ck_castigo_asiento CHECK ((estado IN ('APROBADO', 'ANULADO')) = (id_transaccion IS NOT NULL))
);
COMMENT ON TABLE contabilidad.castigo_deuda IS 'Una deuda que se da por perdida. La propone contabilidad y la aprueba dirección.';
CREATE INDEX IF NOT EXISTS ix_castigo_deuda_estudiante ON contabilidad.castigo_deuda (id_estudiante, fecha);

CREATE TABLE IF NOT EXISTS contabilidad.castigo_deuda_detalle (
  id_castigo bigint NOT NULL REFERENCES contabilidad.castigo_deuda (id_castigo),
  id_partida bigint NOT NULL REFERENCES contabilidad.partida_abierta (id_partida),
  importe    numeric(12,2) NOT NULL CHECK (importe > 0),
  PRIMARY KEY (id_castigo, id_partida)
);
CREATE INDEX IF NOT EXISTS ix_castigo_deuda_detalle_partida ON contabilidad.castigo_deuda_detalle (id_partida);

-- ── El cobro ─────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS contabilidad.cobro_caja (
  id_cobro           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero             varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^CB-[0-9]{4}-[0-9]{4,}$'),
  id_estudiante      bigint REFERENCES persona.persona_estudiante (id_persona),
  id_tienda          bigint REFERENCES infraestructura.tienda (id_tienda),
  fecha              date NOT NULL,
  total              numeric(12,2) NOT NULL CHECK (total > 0),
  efectivo           numeric(12,2) NOT NULL DEFAULT 0 CHECK (efectivo >= 0),
  vuelto             numeric(12,2) NOT NULL DEFAULT 0 CHECK (vuelto >= 0),
  qr                 numeric(12,2) NOT NULL DEFAULT 0 CHECK (qr >= 0),
  referencia_qr      varchar(80),
  saldo_a_favor      numeric(12,2) NOT NULL DEFAULT 0 CHECK (saldo_a_favor >= 0),
  debe               numeric(12,2) NOT NULL DEFAULT 0 CHECK (debe >= 0),
  queda_a_favor      numeric(12,2) NOT NULL DEFAULT 0 CHECK (queda_a_favor >= 0),
  observacion        varchar(200),
  estado             varchar(12) NOT NULL DEFAULT 'POR_REVISAR' CHECK (estado IN ('POR_REVISAR', 'OBSERVADO', 'REVISADO', 'ANULADO')),
  version            integer NOT NULL DEFAULT 1 CHECK (version > 0),
  motivo_correccion  varchar(200),
  motivo_observado   varchar(200),
  motivo_anulacion   varchar(200),
  revisado_por       bigint,
  revisado_en        timestamptz,
  fecha_contable     date,
  efectivo_recibido  numeric(12,2) CHECK (efectivo_recibido >= 0),
  motivo_diferencia  varchar(200),
  id_transaccion     bigint UNIQUE REFERENCES contabilidad.transaccion (id_transaccion),
  fecha_registro     timestamptz NOT NULL DEFAULT now(),
  fecha_modificacion timestamptz,
  version_registro   integer NOT NULL DEFAULT 1,
  id_usuario_creador bigint NOT NULL REFERENCES persona.persona (id_persona),
  id_usuario_modificacion bigint,
  CONSTRAINT ck_cobro_pago CHECK (efectivo + qr + saldo_a_favor + debe = total + queda_a_favor),
  CONSTRAINT ck_cobro_queda_a_favor CHECK (queda_a_favor = 0 OR (saldo_a_favor + debe = 0 AND queda_a_favor < efectivo + qr)),
  CONSTRAINT ck_cobro_alumno CHECK (id_estudiante IS NOT NULL OR saldo_a_favor + debe + queda_a_favor = 0),
  CONSTRAINT ck_cobro_referencia CHECK (qr = 0 OR btrim(referencia_qr) <> ''),
  CONSTRAINT ck_cobro_observado CHECK ((estado = 'OBSERVADO') = (motivo_observado IS NOT NULL)),
  CONSTRAINT ck_cobro_anulado CHECK ((estado = 'ANULADO') = (motivo_anulacion IS NOT NULL)),
  CONSTRAINT ck_cobro_revisado CHECK (num_nonnulls(revisado_por, revisado_en, fecha_contable, efectivo_recibido, id_transaccion) =
    ANY (CASE estado WHEN 'REVISADO' THEN ARRAY[5] WHEN 'ANULADO' THEN ARRAY[0, 5] ELSE ARRAY[0] END)),
  CONSTRAINT ck_cobro_diferencia CHECK (efectivo_recibido IS NULL OR efectivo_recibido = efectivo
    OR (efectivo_recibido > efectivo AND length(btrim(motivo_diferencia)) >= 3)),
  CONSTRAINT ck_cobro_fecha_contable CHECK (fecha_contable >= fecha)
);
COMMENT ON TABLE contabilidad.cobro_caja IS 'Lo que se cobró de una vez, con sus renglones por versión. Se asienta con el check de contabilidad.';
COMMENT ON COLUMN contabilidad.cobro_caja.efectivo IS 'Lo que se quedó en la caja: lo entregado menos el vuelto.';
COMMENT ON COLUMN contabilidad.cobro_caja.version IS 'Versión del contenido: corregir crea la siguiente.';
CREATE INDEX IF NOT EXISTS ix_cobro_caja_fecha ON contabilidad.cobro_caja (fecha, id_cobro);
CREATE INDEX IF NOT EXISTS ix_cobro_caja_creador ON contabilidad.cobro_caja (id_usuario_creador, fecha);
CREATE INDEX IF NOT EXISTS ix_cobro_caja_estudiante ON contabilidad.cobro_caja (id_estudiante, estado) WHERE id_estudiante IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_cobro_caja_sin_revisar ON contabilidad.cobro_caja (fecha) WHERE estado IN ('POR_REVISAR', 'OBSERVADO');

CREATE TABLE IF NOT EXISTS contabilidad.cobro_caja_renglon (
  id_renglon        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_cobro          bigint NOT NULL REFERENCES contabilidad.cobro_caja (id_cobro),
  version           integer NOT NULL,
  orden             integer NOT NULL,
  tipo              varchar(10) NOT NULL CHECK (tipo IN ('DEUDA', 'CLASE', 'ANTICIPO', 'PAQUETE', 'PRODUCTO', 'CASTIGADA')),
  concepto          varchar(300) NOT NULL,
  importe           numeric(12,2) NOT NULL CHECK (importe > 0),
  id_partida        bigint REFERENCES contabilidad.partida_abierta (id_partida),
  id_cita           bigint REFERENCES servicios_educativos.cita (id_cita),
  id_paquete_alumno bigint REFERENCES contabilidad.paquete_alumno (id_paquete_alumno),
  id_bien           bigint REFERENCES inventario.bien (id_bien),
  cantidad          numeric(18,6) CHECK (cantidad > 0),
  precio_unitario   numeric(12,2) CHECK (precio_unitario > 0),
  -- El del catálogo al cobrar: si se vendió a otro, la revisión lo ve aunque el catálogo cambie después.
  precio_lista      numeric(12,2) CHECK (precio_lista IS NULL OR (precio_lista > 0 AND tipo = 'PRODUCTO')),
  id_castigo        bigint REFERENCES contabilidad.castigo_deuda (id_castigo),
  UNIQUE (id_cobro, version, orden),
  CONSTRAINT ck_cobro_renglon_tipo CHECK (num_nonnulls(id_partida, id_cita, id_paquete_alumno, id_bien, id_castigo) = (tipo <> 'ANTICIPO')::int
    AND CASE tipo WHEN 'DEUDA' THEN id_partida IS NOT NULL WHEN 'CLASE' THEN id_cita IS NOT NULL
                  WHEN 'PAQUETE' THEN id_paquete_alumno IS NOT NULL WHEN 'CASTIGADA' THEN id_castigo IS NOT NULL
                  WHEN 'PRODUCTO' THEN id_bien IS NOT NULL ELSE true END),
  CONSTRAINT ck_cobro_renglon_producto CHECK (CASE WHEN tipo = 'PRODUCTO' THEN num_nonnulls(cantidad, precio_unitario) = 2
    AND importe = round(cantidad * precio_unitario, 2) ELSE num_nonnulls(cantidad, precio_unitario) = 0 END)
);
CREATE INDEX IF NOT EXISTS ix_cobro_renglon_partida ON contabilidad.cobro_caja_renglon (id_partida) WHERE id_partida IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_cobro_renglon_cita ON contabilidad.cobro_caja_renglon (id_cita) WHERE id_cita IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_cobro_renglon_bien ON contabilidad.cobro_caja_renglon (id_bien) WHERE id_bien IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_cobro_renglon_paquete ON contabilidad.cobro_caja_renglon (id_paquete_alumno) WHERE id_paquete_alumno IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_cobro_renglon_castigo ON contabilidad.cobro_caja_renglon (id_castigo) WHERE id_castigo IS NOT NULL;

CREATE TABLE IF NOT EXISTS contabilidad.cobro_caja_evento (
  id_evento      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_cobro       bigint NOT NULL REFERENCES contabilidad.cobro_caja (id_cobro),
  tipo           varchar(12) NOT NULL CHECK (tipo IN ('REGISTRADO', 'CORREGIDO', 'OBSERVADO', 'REVISADO', 'ANULADO')),
  version        integer NOT NULL,
  motivo         varchar(200),
  pago           jsonb NOT NULL,
  id_transaccion bigint,
  id_usuario     bigint,
  momento        timestamptz NOT NULL DEFAULT clock_timestamp()
);
COMMENT ON TABLE contabilidad.cobro_caja_evento IS 'Historial de cada cobro, con cómo se pagaba en cada versión. Lo escribe la base.';
CREATE INDEX IF NOT EXISTS ix_cobro_caja_evento_cobro ON contabilidad.cobro_caja_evento (id_cobro, id_evento);

-- ── La rebaja ────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS contabilidad.rebaja_deuda (
  id_rebaja          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero             varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^RB-[0-9]{4}-[0-9]{4,}$'),
  id_estudiante      bigint NOT NULL REFERENCES persona.persona_estudiante (id_persona),
  id_partida         bigint NOT NULL REFERENCES contabilidad.partida_abierta (id_partida),
  id_cobro           bigint REFERENCES contabilidad.cobro_caja (id_cobro),
  fecha              date NOT NULL,
  importe            numeric(12,2) NOT NULL CHECK (importe > 0),
  motivo             varchar(200) NOT NULL CHECK (length(btrim(motivo)) >= 3),
  estado             varchar(14) NOT NULL CHECK (estado IN ('POR_AUTORIZAR', 'POR_REVISAR', 'REVISADA', 'RECHAZADA', 'ANULADA')),
  sobre_el_limite    boolean NOT NULL DEFAULT false,
  autorizada_por     bigint,
  autorizada_en      timestamptz,
  resuelta_motivo    varchar(200),
  revisada_por       bigint,
  revisada_en        timestamptz,
  fecha_contable     date,
  id_transaccion     bigint REFERENCES contabilidad.transaccion (id_transaccion),
  fecha_registro     timestamptz NOT NULL DEFAULT now(),
  fecha_modificacion timestamptz,
  version_registro   integer NOT NULL DEFAULT 1,
  id_usuario_creador bigint NOT NULL,
  id_usuario_modificacion bigint,
  CONSTRAINT ck_rebaja_autorizada CHECK (num_nonnulls(autorizada_por, autorizada_en) = ANY (ARRAY[0, 2])
    AND (NOT sobre_el_limite OR estado NOT IN ('POR_REVISAR', 'REVISADA') OR autorizada_por IS NOT NULL)),
  CONSTRAINT ck_rebaja_separacion CHECK (autorizada_por <> id_usuario_creador AND revisada_por <> id_usuario_creador
    AND autorizada_por <> id_estudiante AND revisada_por <> id_estudiante AND id_usuario_creador <> id_estudiante),
  CONSTRAINT ck_rebaja_revisada CHECK (num_nonnulls(revisada_por, revisada_en, fecha_contable, id_transaccion) =
    ANY (CASE estado WHEN 'REVISADA' THEN ARRAY[4] WHEN 'ANULADA' THEN ARRAY[0, 4] ELSE ARRAY[0] END)),
  CONSTRAINT ck_rebaja_fecha_contable CHECK (fecha_contable >= fecha)
);
COMMENT ON TABLE contabilidad.rebaja_deuda IS 'Lo que se le perdona a un alumno de algo que ya debía. Sola, o dentro de un cobro y en su mismo asiento.';
COMMENT ON COLUMN contabilidad.rebaja_deuda.sobre_el_limite IS 'Pasaba de lo que se puede rebajar sin permiso: no bajó la deuda hasta que otra persona la aprobó.';
CREATE INDEX IF NOT EXISTS ix_rebaja_deuda_partida ON contabilidad.rebaja_deuda (id_partida);
CREATE INDEX IF NOT EXISTS ix_rebaja_deuda_cobro ON contabilidad.rebaja_deuda (id_cobro) WHERE id_cobro IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_rebaja_deuda_asiento ON contabilidad.rebaja_deuda (id_transaccion) WHERE id_transaccion IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_rebaja_deuda_abiertas ON contabilidad.rebaja_deuda (fecha) WHERE estado IN ('POR_AUTORIZAR', 'POR_REVISAR');

-- ── Paquetes y caja dentro de un cobro ───────────────────────────────────────────────────

ALTER TABLE contabilidad.paquete_alumno
  ADD COLUMN IF NOT EXISTS id_cobro bigint REFERENCES contabilidad.cobro_caja (id_cobro),
  DROP CONSTRAINT IF EXISTS ck_paquete_pago;
ALTER TABLE contabilidad.paquete_alumno ADD CONSTRAINT ck_paquete_pago CHECK (CASE WHEN id_cobro IS NULL
  THEN efectivo + qr + debe = precio + queda_a_favor AND (queda_a_favor = 0 OR debe = 0)
  -- El dinero está en el cobro; aquí solo se anota qué parte del precio queda debiendo.
  ELSE efectivo + qr + queda_a_favor = 0 AND debe <= precio AND id_tienda IS NULL END);
COMMENT ON COLUMN contabilidad.paquete_alumno.id_cobro IS 'El cobro que lo vendió: su dinero y su revisión están ahí.';
CREATE INDEX IF NOT EXISTS ix_paquete_alumno_cobro ON contabilidad.paquete_alumno (id_cobro) WHERE id_cobro IS NOT NULL;

ALTER TABLE contabilidad.caja_paquete
  ADD COLUMN IF NOT EXISTS id_cobro bigint REFERENCES contabilidad.cobro_caja (id_cobro),
  DROP CONSTRAINT IF EXISTS ck_caja_paquete_documento;
ALTER TABLE contabilidad.caja_paquete
  ADD CONSTRAINT ck_caja_paquete_documento CHECK (num_nonnulls(id_paquete_alumno, id_declaracion, id_cobro) = 1);
CREATE INDEX IF NOT EXISTS ix_caja_paquete_cobro ON contabilidad.caja_paquete (id_cobro) WHERE id_cobro IS NOT NULL;

-- Las dos vistas ganan el cobro de cada movimiento, al final para no mover las demás columnas.
DO $do$
DECLARE
  v_cobros text := pg_get_viewdef('contabilidad.v_movimiento_caja_cobros'::regclass);
  v_todo text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'contabilidad.v_movimiento_caja'::regclass AND attname = 'id_cobro') THEN RETURN; END IF;
  EXECUTE format('CREATE OR REPLACE VIEW contabilidad.v_movimiento_caja_cobros AS
    SELECT x.*, q.id_cobro FROM (%s) x LEFT JOIN contabilidad.caja_paquete q ON q.id_movimiento = x.id AND x.id_venta IS NULL',
    rtrim(v_cobros, '; '));
  v_todo := rtrim(pg_get_viewdef('contabilidad.v_movimiento_caja'::regclass), '; ');
  EXECUTE format('CREATE OR REPLACE VIEW contabilidad.v_movimiento_caja AS
    SELECT x.*, q.id_cobro FROM (%s) x LEFT JOIN contabilidad.caja_paquete q
        ON q.id_movimiento = x.id AND x.id_venta IS NULL AND x.tipo IN (''COBRO'', ''ANULACION'')', v_todo);
END $do$;

-- Un paquete de un cobro solo cambia con su cobro.
CREATE OR REPLACE FUNCTION contabilidad.fn_paquete_de_cobro()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_paquete text;
  v_cobro text;
BEGIN
  SELECT p.numero, c.numero INTO v_paquete, v_cobro
    FROM contabilidad.paquete_alumno p JOIN contabilidad.cobro_caja c USING (id_cobro) WHERE p.id_paquete_alumno = NEW.id_paquete_alumno;
  IF FOUND AND contabilidad.fn_documento_en_curso() <> v_cobro THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_paquete_de_cobro',
      MESSAGE = format('El paquete %s se vendió en el cobro %s: se revisa, corrige o anula ahí.', v_paquete, v_cobro);
  END IF;
  RETURN NEW;
END $fn$;
-- Antes que el kardex: los triggers del mismo momento corren por orden de nombre.
CREATE OR REPLACE TRIGGER trg_a_paquete_de_cobro BEFORE INSERT ON contabilidad.paquete_movimiento
  FOR EACH ROW WHEN (NEW.tipo IN ('CONFIRMACION', 'OBSERVACION', 'CORRECCION', 'ANULACION'))
  EXECUTE FUNCTION contabilidad.fn_paquete_de_cobro();

-- Corregir el cobro puede cambiar qué parte del paquete queda debiendo, esté observado o no.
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
    IF OLD.estado = 'OBSERVADO' OR (OLD.id_cobro IS NOT NULL AND OLD.estado = 'POR_CONFIRMAR') THEN v_libres := v_libres || c_pago; END IF;
    IF OLD.estado = 'VIGENTE' AND (NEW.vence IS NULL OR NEW.vence > OLD.vence) THEN v_libres := v_libres || 'vence'::text; END IF;
    IF to_jsonb(NEW) - v_libres = to_jsonb(OLD) - v_libres THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_auxiliar_derivado',
    MESSAGE = 'Un paquete vendido no se edita ni se borra: se corrige anulándolo.';
END $fn$;

-- ── Los estados ──────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION contabilidad.fn_cobro_antes()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  c_pago constant text[] := ARRAY['total', 'efectivo', 'vuelto', 'qr', 'referencia_qr', 'saldo_a_favor', 'debe', 'queda_a_favor', 'observacion'];
  c_fijo constant text[] := ARRAY['id_cobro', 'numero', 'id_estudiante', 'id_tienda', 'fecha', 'fecha_registro', 'id_usuario_creador'];
  v_antes jsonb;
  v_ahora jsonb;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_historial_inmutable', MESSAGE = 'Un cobro no se borra: se anula.';
  END IF;
  IF NEW.id_estudiante = NEW.id_usuario_creador THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cobro_separacion',
      MESSAGE = 'Es tu propia cuenta de alumno: tiene que cobrarlo otra persona.';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.estado = 'POR_REVISAR' AND NEW.version = 1 THEN RETURN NEW; END IF;
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cobro_transicion', MESSAGE = 'Un cobro nace por revisar.';
  END IF;
  SELECT jsonb_object_agg(k, to_jsonb(OLD)->k), jsonb_object_agg(k, to_jsonb(NEW)->k) INTO v_antes, v_ahora
    FROM unnest(c_fijo || CASE WHEN NEW.version = OLD.version THEN c_pago ELSE '{}' END) k;
  IF v_antes <> v_ahora OR NEW.version NOT IN (OLD.version, OLD.version + 1)
     OR (NEW.version > OLD.version AND NEW.estado <> 'POR_REVISAR') THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cobro_transicion',
      MESSAGE = 'Un cobro no se edita: se corrige con otra versión o se anula.';
  END IF;
  IF (OLD.estado, NEW.estado) NOT IN (('POR_REVISAR', 'POR_REVISAR'), ('POR_REVISAR', 'OBSERVADO'), ('POR_REVISAR', 'REVISADO'),
       ('POR_REVISAR', 'ANULADO'), ('OBSERVADO', 'OBSERVADO'), ('OBSERVADO', 'POR_REVISAR'), ('OBSERVADO', 'ANULADO'), ('REVISADO', 'ANULADO'))
     OR (OLD.estado = 'OBSERVADO' AND NEW.estado = 'POR_REVISAR' AND NEW.version = OLD.version) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cobro_transicion',
      MESSAGE = format('El cobro %s está %s y no puede pasar a %s.', OLD.numero, lower(replace(OLD.estado, '_', ' ')), lower(replace(NEW.estado, '_', ' ')));
  END IF;
  IF OLD.estado = 'REVISADO' AND (to_jsonb(NEW) - ARRAY['estado', 'motivo_anulacion', 'id_usuario_modificacion'])
       IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['estado', 'motivo_anulacion', 'id_usuario_modificacion']) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cobro_transicion', MESSAGE = 'Lo revisado solo se anula.';
  END IF;
  IF NEW.estado IN ('REVISADO', 'OBSERVADO') AND OLD.estado = 'POR_REVISAR' AND (
       COALESCE(NEW.revisado_por, NEW.id_usuario_modificacion) IS NOT DISTINCT FROM NEW.id_estudiante
       OR EXISTS (SELECT 1 FROM contabilidad.cobro_caja_evento e WHERE e.id_cobro = NEW.id_cobro AND e.tipo IN ('REGISTRADO', 'CORREGIDO')
                     AND e.id_usuario = COALESCE(NEW.revisado_por, NEW.id_usuario_modificacion))) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cobro_separacion',
      MESSAGE = 'Quien cobra no da el check de su propio cobro: tiene que hacerlo otra persona.';
  END IF;
  NEW.version_registro := OLD.version_registro + 1;
  NEW.fecha_modificacion := now();
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_cobro_antes BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.cobro_caja
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_cobro_antes();

CREATE OR REPLACE FUNCTION contabilidad.fn_cobro_anotar()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_tipo text;
BEGIN
  v_tipo := CASE WHEN TG_OP = 'INSERT' THEN 'REGISTRADO' WHEN NEW.version > OLD.version THEN 'CORREGIDO'
                 WHEN NEW.estado <> OLD.estado THEN NEW.estado END;
  IF v_tipo IS NULL THEN RETURN NULL; END IF;
  INSERT INTO contabilidad.cobro_caja_evento (id_cobro, tipo, version, motivo, pago, id_transaccion, id_usuario)
  VALUES (NEW.id_cobro, v_tipo, NEW.version,
          CASE v_tipo WHEN 'CORREGIDO' THEN NEW.motivo_correccion WHEN 'OBSERVADO' THEN NEW.motivo_observado
                      WHEN 'ANULADO' THEN NEW.motivo_anulacion WHEN 'REVISADO' THEN NEW.motivo_diferencia END,
          jsonb_build_object('total', NEW.total::text, 'efectivo', NEW.efectivo::text, 'vuelto', NEW.vuelto::text, 'qr', NEW.qr::text,
            'referencia_qr', NEW.referencia_qr, 'saldo_a_favor', NEW.saldo_a_favor::text, 'debe', NEW.debe::text, 'queda_a_favor', NEW.queda_a_favor::text),
          NEW.id_transaccion, COALESCE(NEW.id_usuario_modificacion, NEW.id_usuario_creador));
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_cobro_anotar AFTER INSERT OR UPDATE ON contabilidad.cobro_caja
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_cobro_anotar();

-- Al terminar, los renglones suman el total y cada paquete lleva lo suyo.
CREATE OR REPLACE FUNCTION contabilidad.fn_cobro_completo()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  c contabilidad.cobro_caja;
  v_total numeric;
  v_debe numeric;
  v_sin_alumno boolean;
BEGIN
  SELECT * INTO c FROM contabilidad.cobro_caja WHERE id_cobro = NEW.id_cobro;
  SELECT COALESCE(SUM(r.importe), 0), COALESCE(SUM(p.debe), 0), COALESCE(bool_or(r.tipo <> 'PRODUCTO'), false) AND c.id_estudiante IS NULL
    INTO v_total, v_debe, v_sin_alumno
    FROM contabilidad.cobro_caja_renglon r LEFT JOIN contabilidad.paquete_alumno p USING (id_paquete_alumno)
   WHERE r.id_cobro = c.id_cobro AND r.version = c.version;
  IF v_total <> c.total OR v_debe <> c.debe OR v_sin_alumno THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_cobro_renglones',
      MESSAGE = format('Los renglones del cobro %s suman Bs %s y el cobro dice Bs %s. No se guardó nada.', c.numero, v_total, c.total);
  END IF;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_cobro_completo ON contabilidad.cobro_caja;
CREATE CONSTRAINT TRIGGER trg_cobro_completo AFTER INSERT OR UPDATE ON contabilidad.cobro_caja
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_cobro_completo();

CREATE OR REPLACE FUNCTION contabilidad.fn_rebaja_antes()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  c_fijo constant text[] := ARRAY['estado', 'autorizada_por', 'autorizada_en', 'resuelta_motivo', 'revisada_por', 'revisada_en', 'fecha_contable',
    'id_transaccion', 'fecha_modificacion', 'version_registro', 'id_usuario_modificacion'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_historial_inmutable', MESSAGE = 'Una rebaja no se borra: se anula.';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.estado = (CASE WHEN NEW.sobre_el_limite THEN 'POR_AUTORIZAR' ELSE 'POR_REVISAR' END) THEN RETURN NEW; END IF;
  ELSIF to_jsonb(NEW) - c_fijo = to_jsonb(OLD) - c_fijo AND (OLD.estado, NEW.estado) IN (
       ('POR_AUTORIZAR', 'POR_REVISAR'), ('POR_AUTORIZAR', 'RECHAZADA'), ('POR_AUTORIZAR', 'ANULADA'),
       ('POR_REVISAR', 'REVISADA'), ('POR_REVISAR', 'RECHAZADA'), ('POR_REVISAR', 'ANULADA'), ('REVISADA', 'ANULADA')) THEN
    NEW.version_registro := OLD.version_registro + 1;
    NEW.fecha_modificacion := now();
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_rebaja_transicion',
    MESSAGE = format('La rebaja %s está %s y no admite ese cambio.', NEW.numero,
      lower(replace(CASE WHEN TG_OP = 'UPDATE' THEN OLD.estado ELSE NEW.estado END, '_', ' ')));
END $fn$;
CREATE OR REPLACE TRIGGER trg_rebaja_antes BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.rebaja_deuda
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_rebaja_antes();

CREATE OR REPLACE FUNCTION contabilidad.fn_castigo_antes()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  c_libre constant text[] := ARRAY['estado', 'resuelto_por', 'resuelto_en', 'resuelto_motivo', 'fecha', 'id_transaccion', 'motivo_anulacion',
    'fecha_modificacion', 'version_registro', 'id_usuario_modificacion'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_historial_inmutable', MESSAGE = 'Un castigo no se borra: se rechaza o se anula.';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.estado = 'PROPUESTO' THEN RETURN NEW; END IF;
  ELSIF to_jsonb(NEW) - c_libre = to_jsonb(OLD) - c_libre
     AND (OLD.estado, NEW.estado) IN (('PROPUESTO', 'APROBADO'), ('PROPUESTO', 'RECHAZADO'), ('APROBADO', 'ANULADO')) THEN
    IF NEW.estado = 'ANULADO' AND EXISTS (SELECT 1 FROM contabilidad.cobro_caja_renglon r JOIN contabilidad.cobro_caja c USING (id_cobro, version)
                                           WHERE r.id_castigo = NEW.id_castigo AND c.estado <> 'ANULADO') THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_castigo_recuperado',
        MESSAGE = format('De la deuda castigada %s ya se cobró una parte. Anula primero ese cobro.', NEW.numero);
    END IF;
    NEW.version_registro := OLD.version_registro + 1;
    NEW.fecha_modificacion := now();
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_castigo_transicion',
    MESSAGE = format('El castigo %s ya no está propuesto.', NEW.numero);
END $fn$;
CREATE OR REPLACE TRIGGER trg_castigo_antes BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.castigo_deuda
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_castigo_antes();

-- Revertir el asiento por cualquier camino obliga a que su documento quede anulado en la misma operación.
CREATE OR REPLACE FUNCTION contabilidad.fn_cobro_sigue_a_su_asiento()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_numero text;
BEGIN
  SELECT x.numero INTO v_numero FROM (
    SELECT numero FROM contabilidad.cobro_caja WHERE id_transaccion = NEW.id_transaccion_revertida AND estado <> 'ANULADO'
    UNION ALL SELECT numero FROM contabilidad.rebaja_deuda WHERE id_transaccion = NEW.id_transaccion_revertida AND estado <> 'ANULADA'
    UNION ALL SELECT numero FROM contabilidad.castigo_deuda WHERE id_transaccion = NEW.id_transaccion_revertida AND estado <> 'ANULADO') x LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cobro_y_asiento',
      MESSAGE = format('Ese asiento es de %s: anula el documento y su asiento se revierte con él.', v_numero);
  END IF;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_cobro_sigue_a_su_asiento ON contabilidad.transaccion;
CREATE CONSTRAINT TRIGGER trg_cobro_sigue_a_su_asiento AFTER INSERT ON contabilidad.transaccion DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.id_transaccion_revertida IS NOT NULL) EXECUTE FUNCTION contabilidad.fn_cobro_sigue_a_su_asiento();

-- ── Historial y auditoría ────────────────────────────────────────────────────────────────

-- Cuelgan de clases y de deudas: vaciar esas en una base que todavía no tiene cobros no pierde nada.
CREATE OR REPLACE FUNCTION contabilidad.fn_impedir_vaciado_con_filas()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_hay boolean;
BEGIN
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I)', TG_TABLE_SCHEMA, TG_TABLE_NAME) INTO v_hay;
  IF v_hay THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_documento_contabilizado',
      MESSAGE = format('La tabla %s.%s guarda documentos contabilizados y no se vacía.', TG_TABLE_SCHEMA, TG_TABLE_NAME);
  END IF;
  RETURN NULL;
END $fn$;

DO $do$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cobro_caja_renglon', 'cobro_caja_evento', 'castigo_deuda_detalle'] LOOP
    EXECUTE format('CREATE OR REPLACE TRIGGER trg_historial_inmutable BEFORE UPDATE OR DELETE ON contabilidad.%I '
      || 'FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_historial_inmutable()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['cobro_caja', 'cobro_caja_renglon', 'cobro_caja_evento', 'rebaja_deuda', 'castigo_deuda', 'castigo_deuda_detalle'] LOOP
    EXECUTE format('CREATE OR REPLACE TRIGGER trg_impedir_vaciado BEFORE TRUNCATE ON contabilidad.%I '
      || 'FOR EACH STATEMENT EXECUTE FUNCTION contabilidad.fn_impedir_vaciado_con_filas()', t);
    PERFORM seguridad.fn_auditar_tabla(format('contabilidad.%I', t)::regclass);
  END LOOP;
END $do$;

-- ── Cuentas ──────────────────────────────────────────────────────────────────────────────

-- Las dos vienen en el plan sin usar: se activan una sola vez. Si el contador ya eligió otras, no se tocan.
UPDATE contabilidad.grupo_cuenta g SET estado_registro = 'Activo'
  FROM (VALUES ('5.13', 'INCOBRABLES'), ('4.5', 'RECUPERACION_INCOBRABLES')) AS v(grupo, llave)
 WHERE g.codigo = v.grupo AND g.estado_registro <> 'Activo'
   AND NOT EXISTS (SELECT 1 FROM contabilidad.configuracion_cuenta_operativa o WHERE o.codigo = v.llave);
UPDATE contabilidad.cuenta c SET estado_registro = 'Activo'
  FROM (VALUES ('5.13.004', 'INCOBRABLES'), ('4.5.004', 'RECUPERACION_INCOBRABLES')) AS v(cuenta, llave)
 WHERE c.codigo = v.cuenta AND c.estado_registro <> 'Activo'
   AND NOT EXISTS (SELECT 1 FROM contabilidad.configuracion_cuenta_operativa o WHERE o.codigo = v.llave);

INSERT INTO contabilidad.configuracion_cuenta_operativa (codigo, nombre, descripcion, id_cuenta, es_obligatoria, por_confirmar)
SELECT v.codigo, v.nombre, v.descripcion, c.id_cuenta, true, true
  FROM (VALUES
    ('INCOBRABLES', 'Deudas de alumnos que se castigan', 'Lo que se da por perdido cuando dirección aprueba el castigo.', '5.13.004'),
    ('RECUPERACION_INCOBRABLES', 'Pagos de deudas ya castigadas', 'Lo que un alumno paga después de que su deuda se dio por perdida.', '4.5.004')
  ) AS v(codigo, nombre, descripcion, cuenta)
  JOIN contabilidad.cuenta c ON c.codigo = v.cuenta AND lower(COALESCE(c.estado_registro, 'activo')) = 'activo'
ON CONFLICT (codigo) DO NOTHING;

-- El castigo es un gasto y su recuperación un ingreso: otra naturaleza descuadraría los resultados.
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_tipo_cuenta_de_incobrables()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_esperado constant text := CASE NEW.codigo WHEN 'INCOBRABLES' THEN 'GASTO' ELSE 'INGRESO' END;
  v_codigo text;
  v_tipo text;
BEGIN
  SELECT c.codigo, g.sub_tipo INTO v_codigo, v_tipo FROM contabilidad.cuenta c JOIN contabilidad.grupo_cuenta g USING (id_grupo_cuenta)
   WHERE c.id_cuenta = NEW.id_cuenta;
  IF v_tipo <> v_esperado THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_cuenta_operativa_tipo', COLUMN = 'id_cuenta',
      MESSAGE = format('La cuenta %s es de tipo %s y «%s» necesita una de tipo %s.', v_codigo, v_tipo, NEW.nombre, v_esperado);
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_cuenta_de_incobrables_tipo BEFORE INSERT OR UPDATE OF id_cuenta, codigo ON contabilidad.configuracion_cuenta_operativa
  FOR EACH ROW WHEN (NEW.codigo IN ('INCOBRABLES', 'RECUPERACION_INCOBRABLES')) EXECUTE FUNCTION contabilidad.fn_exigir_tipo_cuenta_de_incobrables();
