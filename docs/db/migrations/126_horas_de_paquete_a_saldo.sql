-- 126_horas_de_paquete_a_saldo.sql
-- Propósito:
--   Devolver lo que queda de un paquete ya usado. Las horas libres salen del paquete y lo que costaron pasa a saldo a
--   favor del alumno, que lo usa o se le devuelve. Se pide con un motivo y otra persona le da el check: solo entonces
--   se asienta. Si el paquete todavía se debe, ese valor baja primero la deuda.
--   En el kardex salen como un VENCIMIENTO: horas que se van sin usarse. Este documento dice que no fue por la fecha.
--
-- Datos: no modifica filas. Idempotente.

CREATE TABLE IF NOT EXISTS contabilidad.horas_a_favor (
  id_horas_a_favor   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero             varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^HF-[0-9]{4}-[0-9]{4,}$'),
  id_paquete_alumno  bigint NOT NULL REFERENCES contabilidad.paquete_alumno (id_paquete_alumno),
  id_estudiante      bigint NOT NULL REFERENCES persona.persona_estudiante (id_persona),
  fecha              date NOT NULL,
  minutos            integer NOT NULL CHECK (minutos > 0),
  valor              numeric(12,2) NOT NULL CHECK (valor > 0),
  a_deuda            numeric(12,2) CHECK (a_deuda >= 0 AND a_deuda <= valor),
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
  CONSTRAINT ck_horas_a_favor_resuelto CHECK ((estado = 'PROPUESTO') = (num_nonnulls(resuelto_por, resuelto_en) = 0)),
  CONSTRAINT ck_horas_a_favor_separacion CHECK (resuelto_por <> id_usuario_creador AND resuelto_por <> id_estudiante AND id_usuario_creador <> id_estudiante),
  CONSTRAINT ck_horas_a_favor_asiento CHECK ((estado IN ('APROBADO', 'ANULADO')) = (num_nonnulls(id_transaccion, a_deuda) = 2)
    AND num_nonnulls(id_transaccion, a_deuda) IN (0, 2))
);
COMMENT ON TABLE contabilidad.horas_a_favor IS
  'Horas libres de un paquete que dejan de poder usarse y pasan a saldo a favor. Lo pide quien atiende y lo aprueba contabilidad.';
COMMENT ON COLUMN contabilidad.horas_a_favor.a_deuda IS 'De ese valor, cuánto bajó lo que todavía debía por el paquete. El resto quedó a su favor.';
CREATE UNIQUE INDEX IF NOT EXISTS ux_horas_a_favor_propuesta ON contabilidad.horas_a_favor (id_paquete_alumno) WHERE estado = 'PROPUESTO';
CREATE INDEX IF NOT EXISTS ix_horas_a_favor_paquete ON contabilidad.horas_a_favor (id_paquete_alumno);
CREATE INDEX IF NOT EXISTS ix_horas_a_favor_estudiante ON contabilidad.horas_a_favor (id_estudiante, fecha);

CREATE OR REPLACE FUNCTION contabilidad.fn_horas_a_favor_antes()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  c_libre constant text[] := ARRAY['estado', 'resuelto_por', 'resuelto_en', 'resuelto_motivo', 'fecha', 'a_deuda', 'id_transaccion',
    'motivo_anulacion', 'fecha_modificacion', 'version_registro', 'id_usuario_modificacion'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_historial_inmutable', MESSAGE = 'Este documento no se borra: se rechaza o se anula.';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.estado = 'PROPUESTO' THEN RETURN NEW; END IF;
  ELSIF to_jsonb(NEW) - c_libre = to_jsonb(OLD) - c_libre
     AND (OLD.estado, NEW.estado) IN (('PROPUESTO', 'APROBADO'), ('PROPUESTO', 'RECHAZADO'), ('APROBADO', 'ANULADO'))
     AND (OLD.id_transaccion IS NULL OR (NEW.id_transaccion, NEW.a_deuda, NEW.fecha) = (OLD.id_transaccion, OLD.a_deuda, OLD.fecha)) THEN
    NEW.version_registro := OLD.version_registro + 1;
    NEW.fecha_modificacion := now();
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_horas_a_favor_transicion',
    MESSAGE = format('El documento %s ya no está propuesto.', NEW.numero);
END $fn$;
CREATE OR REPLACE TRIGGER trg_horas_a_favor_antes BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.horas_a_favor
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_horas_a_favor_antes();

-- Al confirmar: anulado y con el asiento revertido son lo mismo, y el kardex tiene sus horas.
CREATE OR REPLACE FUNCTION contabilidad.fn_horas_a_favor_sigue_a_su_asiento()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  h contabilidad.horas_a_favor;
BEGIN
  SELECT * INTO h FROM contabilidad.horas_a_favor WHERE id_transaccion = COALESCE(
    (to_jsonb(NEW) ->> 'id_transaccion_revertida')::bigint, (to_jsonb(NEW) ->> 'id_transaccion')::bigint);
  IF FOUND AND ((h.estado = 'ANULADO') <> EXISTS (SELECT 1 FROM contabilidad.transaccion t WHERE t.id_transaccion_revertida = h.id_transaccion)
     OR NOT EXISTS (SELECT 1 FROM contabilidad.paquete_movimiento k WHERE k.id_transaccion = h.id_transaccion
                       AND (k.id_paquete_alumno, k.tipo, k.minutos, k.valor) = (h.id_paquete_alumno, 'VENCIMIENTO', h.minutos, h.valor))) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_cobro_y_asiento',
      MESSAGE = format('Ese asiento es de %s: el documento, sus horas y su asiento van juntos.', h.numero);
  END IF;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_horas_a_favor_y_asiento ON contabilidad.transaccion;
CREATE CONSTRAINT TRIGGER trg_horas_a_favor_y_asiento AFTER INSERT ON contabilidad.transaccion DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.id_transaccion_revertida IS NOT NULL) EXECUTE FUNCTION contabilidad.fn_horas_a_favor_sigue_a_su_asiento();
DROP TRIGGER IF EXISTS trg_horas_a_favor_y_asiento ON contabilidad.horas_a_favor;
CREATE CONSTRAINT TRIGGER trg_horas_a_favor_y_asiento AFTER UPDATE ON contabilidad.horas_a_favor DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.id_transaccion IS NOT NULL) EXECUTE FUNCTION contabilidad.fn_horas_a_favor_sigue_a_su_asiento();

CREATE OR REPLACE TRIGGER trg_impedir_vaciado BEFORE TRUNCATE ON contabilidad.horas_a_favor
  FOR EACH STATEMENT EXECUTE FUNCTION contabilidad.fn_impedir_vaciado_con_filas();
SELECT seguridad.fn_auditar_tabla('contabilidad.horas_a_favor'::regclass);
