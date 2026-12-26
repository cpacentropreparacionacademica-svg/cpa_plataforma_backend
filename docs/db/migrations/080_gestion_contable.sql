-- 080_gestion_contable.sql
-- Propósito:
--   Año contable («gestión») con apertura, cierre y reapertura.
--
-- Cómo funciona:
--   * Una gestión tiene fechas propias y agrupa los periodos (meses) que ya existían. Esta
--     migración no crea ninguna: la crea el contador desde la pantalla. Mientras no haya
--     gestiones, ninguna regla de aquí cambia lo que ya funciona.
--   * `asiento_de_gestion` dice qué asientos son de apertura, ajuste o cierre. Va aparte porque la
--     cabecera de un asiento no se edita.
--   * El cierre es un paquete (`cierre_gestion`) de hasta cuatro asientos. Son los únicos que
--     entran en un mes cerrado, y solo dentro de la transacción que cierra o reabre.
--   * Reabrir revierte el paquete con asientos inversos. Nada se borra.
--
-- Convive en cualquier orden con las migraciones 060-079. No modifica datos. Idempotente.

-- En el mismo orden en que las toca la API, y todas de una vez: así no se traba con una operación a medias.
SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['persona.persona', 'servicios_educativos.clase_por_hora',
  'contabilidad.transaccion', 'contabilidad.periodo_contable'], 'SHARE ROW EXCLUSIVE');

CREATE TABLE IF NOT EXISTS contabilidad.gestion_contable (
  id_gestion    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  anio          integer NOT NULL GENERATED ALWAYS AS (EXTRACT(year FROM fecha_fin)::integer) STORED,
  fecha_inicio  date NOT NULL,
  fecha_fin     date NOT NULL,
  estado        varchar(10) NOT NULL DEFAULT 'ABIERTA' CHECK (estado IN ('ABIERTA', 'CERRADA', 'REABIERTA')),
  version_fila  integer NOT NULL DEFAULT 1,
  creado_por    bigint,
  creado_en     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ux_gestion_anio UNIQUE (anio),
  CONSTRAINT ck_gestion_fechas CHECK (EXTRACT(day FROM fecha_inicio) = 1 AND EXTRACT(day FROM fecha_fin + 1) = 1
    AND fecha_fin > fecha_inicio AND fecha_fin < fecha_inicio + interval '1 year' AND fecha_inicio >= DATE '2000-01-01'),
  CONSTRAINT ex_gestion_sin_solape EXCLUDE USING gist (daterange(fecha_inicio, fecha_fin, '[]') WITH &&)
);
COMMENT ON TABLE contabilidad.gestion_contable IS 'Año contable. Sus meses son los de periodo_contable (migración 080).';

CREATE TABLE IF NOT EXISTS contabilidad.cierre_gestion (
  id_cierre     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero        varchar(20) NOT NULL UNIQUE,
  id_gestion    bigint NOT NULL REFERENCES contabilidad.gestion_contable (id_gestion),
  estado        varchar(10) NOT NULL DEFAULT 'VIGENTE' CHECK (estado IN ('VIGENTE', 'REVERTIDO')),
  ingresos      numeric(18,2) NOT NULL,
  gastos        numeric(18,2) NOT NULL,
  resultado     numeric(18,2) NOT NULL GENERATED ALWAYS AS (ingresos - gastos) STORED,
  trasladado    numeric(18,2) NOT NULL,
  huella        varchar(64) NOT NULL,
  aceptadas     jsonb NOT NULL DEFAULT '[]',
  control       jsonb NOT NULL DEFAULT '[]',
  cerrado_por   bigint NOT NULL REFERENCES persona.persona (id_persona),
  cerrado_en    timestamptz NOT NULL DEFAULT now(),
  reabierto_por bigint REFERENCES persona.persona (id_persona),
  reabierto_en  timestamptz,
  motivo_reapertura text,
  CONSTRAINT ck_cierre_reapertura CHECK (CASE WHEN estado = 'VIGENTE'
    THEN num_nonnulls(reabierto_por, reabierto_en, motivo_reapertura) = 0
    ELSE num_nulls(reabierto_por, reabierto_en) = 0 AND length(btrim(COALESCE(motivo_reapertura, ''))) >= 3 END),
  CONSTRAINT ck_reabre_otra_persona CHECK (reabierto_por <> cerrado_por)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_cierre_vigente ON contabilidad.cierre_gestion (id_gestion) WHERE estado = 'VIGENTE';
COMMENT ON TABLE contabilidad.cierre_gestion IS 'Paquete de cierre: cierre de resultados, cierre de balance, apertura y traslado.';
COMMENT ON COLUMN contabilidad.cierre_gestion.control IS 'La lista de control tal como estaba al cerrar.';

CREATE TABLE IF NOT EXISTS contabilidad.asiento_de_gestion (
  id_transaccion bigint PRIMARY KEY REFERENCES contabilidad.transaccion (id_transaccion),
  id_gestion     bigint NOT NULL REFERENCES contabilidad.gestion_contable (id_gestion),
  clase          varchar(20) NOT NULL CHECK (clase IN
                   ('APERTURA_INICIAL', 'AJUSTE', 'CIERRE_RESULTADOS', 'CIERRE_BALANCE', 'APERTURA', 'TRASLADO')),
  id_cierre      bigint REFERENCES contabilidad.cierre_gestion (id_cierre),
  vigente        boolean NOT NULL DEFAULT true,
  CONSTRAINT ck_asiento_de_gestion_paquete CHECK ((clase IN ('APERTURA_INICIAL', 'AJUSTE')) = (id_cierre IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_apertura_vigente ON contabilidad.asiento_de_gestion (id_gestion)
  WHERE vigente AND clase IN ('APERTURA_INICIAL', 'APERTURA');
CREATE UNIQUE INDEX IF NOT EXISTS ux_asiento_de_cierre ON contabilidad.asiento_de_gestion (id_cierre, clase)
  WHERE vigente AND id_cierre IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_asiento_de_gestion ON contabilidad.asiento_de_gestion (id_gestion, clase);
COMMENT ON COLUMN contabilidad.asiento_de_gestion.vigente IS
  'false: revertido, o es él mismo un asiento inverso. La clase se conserva para que los reportes lo reconozcan.';

-- ── Quién puede escribir ─────────────────────────────────────────────────────────────────

-- La API declara el proceso con `cpa.motor_gestion` = «<transacción>:<modo>». Atado al número de
-- transacción, no sobrevive a ella ni se hereda en una conexión reutilizada.
CREATE OR REPLACE FUNCTION contabilidad.fn_motor_gestion()
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT CASE WHEN split_part(current_setting('cpa.motor_gestion', true), ':', 1) = pg_current_xact_id_if_assigned()::text
              THEN split_part(current_setting('cpa.motor_gestion', true), ':', 2) END
$fn$;
CREATE OR REPLACE FUNCTION contabilidad.fn_iniciar_motor_gestion(p_modo text)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  IF p_modo NOT IN ('APERTURA', 'PAQUETE', 'NINGUNO') THEN RAISE EXCEPTION 'Modo desconocido: %', p_modo; END IF;
  PERFORM set_config('cpa.motor_gestion', format('%s:%s', pg_current_xact_id(), NULLIF(p_modo, 'NINGUNO')), true);
END $fn$;

-- El mismo cuerpo de la 037 más la excepción del paquete y lo anterior a la primera gestión: esas
-- fechas pueden no tener un mes creado, y su saldo forma parte del balance ya cerrado.
-- El turno (3704, 1) lo toma en exclusiva quien cierra la gestión.
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_periodo_abierto(p_fecha date)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad' AS $fn$
DECLARE
  v_estado text;
  v_primera date;
BEGIN
  IF p_fecha IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock_shared(3701, (EXTRACT(year FROM p_fecha) * 100 + EXTRACT(month FROM p_fecha))::int);
  -- La consulta va DESPUÉS del bloqueo: así ve un cierre confirmado mientras esperaba.
  v_estado := contabilidad.fn_periodo_estado_en(p_fecha);
  IF v_estado IN ('CERRADO', 'EN_CIERRE') AND contabilidad.fn_motor_gestion() IS DISTINCT FROM 'PAQUETE' THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000', CONSTRAINT = 'ck_periodo_abierto',
      MESSAGE = format('El periodo contable del %s está en estado %s y no admite movimientos. '
        || 'Registra el asiento en un periodo abierto o pide a dirección que lo reabra.', p_fecha, v_estado);
  END IF;
  SELECT MIN(fecha_inicio) INTO v_primera FROM contabilidad.gestion_contable;
  IF p_fecha < v_primera THEN
    PERFORM pg_advisory_xact_lock_shared(3704, 1);
    IF EXISTS (SELECT 1 FROM contabilidad.gestion_contable WHERE estado = 'CERRADA') THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_periodo_abierto',
        MESSAGE = format('El %s es anterior a la primera gestión contable, que ya está cerrada, y no admite movimientos. '
          || 'Registra el asiento en un periodo abierto.', to_char(p_fecha, 'DD/MM/YYYY'));
    END IF;
  END IF;
END $fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_asiento_reservado()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  IF contabilidad.fn_motor_gestion() IS NOT NULL THEN RETURN NEW; END IF;
  IF NEW.id_transaccion_revertida IS NOT NULL THEN
    -- Bloquea la fila: una apertura que se está adoptando no puede anularse a la vez.
    PERFORM 1 FROM contabilidad.asiento_de_gestion a
      WHERE a.id_transaccion = NEW.id_transaccion_revertida AND a.clase <> 'AJUSTE' FOR SHARE;
    IF FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_asiento_de_gestion',
        MESSAGE = 'Este asiento es de apertura o cierre de gestión y no se anula por separado. '
          || 'La apertura del primer año se corrige en su pantalla; un cierre se deshace reabriendo la gestión.';
    END IF;
  ELSIF (NEW.sub_tipo_transaccion LIKE 'BALANCE\_APERTURA%' OR NEW.sub_tipo_transaccion IN
          ('CIERRE_RESULTADOS', 'CIERRE_BALANCE', 'APERTURA_GESTION', 'TRASLADO_RESULTADO'))
        AND EXISTS (SELECT 1 FROM contabilidad.gestion_contable) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_asiento_de_gestion',
      MESSAGE = 'Los asientos de apertura y cierre los genera la gestión contable. No se registran a mano.';
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_asiento_reservado BEFORE INSERT ON contabilidad.transaccion
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_asiento_reservado();

-- Lo que entró con la excepción tiene que ser del paquete. Se comprueba al confirmar.
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_asiento_de_paquete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM contabilidad.asiento_de_gestion a JOIN contabilidad.cierre_gestion c USING (id_cierre)
                  WHERE a.id_transaccion = NEW.id_transaccion
                    AND now() IN (c.cerrado_en, c.reabierto_en)) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_periodo_abierto',
      MESSAGE = 'Ese asiento no pertenece al cierre de la gestión y no puede entrar en un periodo cerrado.';
  END IF;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_asiento_de_paquete ON contabilidad.transaccion;
CREATE CONSTRAINT TRIGGER trg_asiento_de_paquete AFTER INSERT ON contabilidad.transaccion
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (contabilidad.fn_motor_gestion() = 'PAQUETE')
  EXECUTE FUNCTION contabilidad.fn_exigir_asiento_de_paquete();

-- ── Meses de una gestión ─────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION contabilidad.fn_periodo_de_gestion()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_fila contabilidad.periodo_contable := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  v_anterior text;
  v_estado text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM contabilidad.gestion_contable
                  WHERE v_fila.fecha_inicio BETWEEN fecha_inicio AND fecha_fin
                     OR (TG_OP <> 'INSERT' AND OLD.fecha_inicio BETWEEN fecha_inicio AND fecha_fin)) THEN
    RETURN v_fila;
  END IF;
  -- De a uno: cerrar un mes mientras se reabre el anterior dejaría un hueco.
  PERFORM pg_advisory_xact_lock(3704, 0);
  SELECT g.estado INTO v_estado FROM contabilidad.gestion_contable g
   WHERE v_fila.fecha_inicio BETWEEN g.fecha_inicio AND g.fecha_fin;

  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND (NEW.fecha_inicio, NEW.fecha_fin, NEW.anio, NEW.mes, NEW.codigo)
       IS DISTINCT FROM (OLD.fecha_inicio, OLD.fecha_fin, OLD.anio, OLD.mes, OLD.codigo))
     OR (TG_OP = 'UPDATE' AND lower(COALESCE(NEW.estado_registro, 'activo')) <> 'activo') THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_mes_de_gestion',
      MESSAGE = format('El mes %s forma parte de una gestión contable: se cierra o se reabre, pero no se retira.', v_fila.codigo);
  END IF;

  IF NEW.estado IN ('EN_CIERRE', 'CERRADO') AND (TG_OP = 'INSERT' OR OLD.estado NOT IN ('EN_CIERRE', 'CERRADO')) THEN
    SELECT p.codigo INTO v_anterior FROM contabilidad.periodo_contable p
     WHERE p.fecha_inicio < NEW.fecha_inicio AND p.estado <> 'CERRADO'
       AND lower(COALESCE(p.estado_registro, 'activo')) = 'activo'
       AND p.fecha_inicio >= (SELECT MIN(fecha_inicio) FROM contabilidad.gestion_contable)
     ORDER BY p.fecha_inicio LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_meses_en_orden',
        MESSAGE = format('Los meses se cierran en orden: antes de %s falta cerrar %s.', NEW.codigo, v_anterior);
    END IF;
  ELSIF TG_OP = 'UPDATE' AND OLD.estado = 'CERRADO' AND NEW.estado = 'REABIERTO' THEN
    IF v_estado = 'CERRADA' THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_gestion_cerrada',
        MESSAGE = format('El mes %s es de una gestión cerrada. Primero hay que reabrir la gestión.', NEW.codigo);
    ELSIF NEW.id_usuario_reapertura = OLD.id_usuario_cierre THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_reabre_otra_persona',
        MESSAGE = format('El mes %s lo cerraste tú: tiene que reabrirlo otra persona.', NEW.codigo);
    END IF;
  END IF;
  RETURN NEW;
END $fn$;
-- El nombre lo coloca antes que `trg_periodo_contable_transicion`: primero este turno, después el mes.
CREATE OR REPLACE TRIGGER trg_periodo_a_gestion BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.periodo_contable
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_periodo_de_gestion();

-- ── Estados de la gestión ────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION contabilidad.fn_gestion_transicion()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_fin date;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_gestion_estado', MESSAGE = 'Una gestión contable no se borra.';
  END IF;
  PERFORM pg_advisory_xact_lock(3704, 0);
  IF TG_OP = 'INSERT' OR (NEW.fecha_inicio, NEW.fecha_fin) IS DISTINCT FROM (OLD.fecha_inicio, OLD.fecha_fin) THEN
    IF NEW.estado <> 'ABIERTA' OR (TG_OP = 'UPDATE' AND (
         EXISTS (SELECT 1 FROM contabilidad.gestion_contable WHERE fecha_inicio > OLD.fecha_fin)
      OR EXISTS (SELECT 1 FROM contabilidad.cierre_gestion WHERE id_gestion = OLD.id_gestion)
      OR EXISTS (SELECT 1 FROM contabilidad.periodo_contable WHERE estado IN ('CERRADO', 'EN_CIERRE')
                  AND fecha_inicio BETWEEN OLD.fecha_inicio AND OLD.fecha_fin))) THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_gestion_fechas_fijas',
        MESSAGE = 'Las fechas ya no se cambian: la gestión tiene meses cerrados, ya se cerró o existe la siguiente.';
    END IF;
    SELECT MAX(fecha_fin) INTO v_fin FROM contabilidad.gestion_contable WHERE id_gestion IS DISTINCT FROM NEW.id_gestion;
    IF NEW.fecha_inicio <> v_fin + 1 THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_gestion_contigua', COLUMN = 'fecha_inicio',
        MESSAGE = format('La gestión tiene que empezar el %s, al día siguiente de la anterior.', to_char(v_fin + 1, 'DD/MM/YYYY'));
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.estado <> OLD.estado AND NOT (
         (OLD.estado IN ('ABIERTA', 'REABIERTA') AND NEW.estado = 'CERRADA') OR (OLD.estado = 'CERRADA' AND NEW.estado = 'REABIERTA')) THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_gestion_estado',
        MESSAGE = format('La gestión %s no puede pasar de %s a %s.', OLD.anio, OLD.estado, NEW.estado);
    END IF;
    IF NEW.estado = 'CERRADA' AND OLD.estado <> 'CERRADA' THEN
      PERFORM pg_advisory_xact_lock(3704, 1);
      IF EXISTS (SELECT 1 FROM contabilidad.gestion_contable WHERE fecha_fin < NEW.fecha_inicio AND estado <> 'CERRADA') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_gestion_anterior', MESSAGE = 'Primero hay que cerrar la gestión anterior.';
      END IF;
      IF (SELECT COUNT(*) FILTER (WHERE estado = 'CERRADO') <> EXTRACT(year FROM age(NEW.fecha_fin + 1, NEW.fecha_inicio)) * 12
                 + EXTRACT(month FROM age(NEW.fecha_fin + 1, NEW.fecha_inicio))
            FROM contabilidad.periodo_contable WHERE fecha_inicio BETWEEN NEW.fecha_inicio AND NEW.fecha_fin
             AND lower(COALESCE(estado_registro, 'activo')) = 'activo') THEN
        RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_meses_en_orden', MESSAGE = 'Quedan meses de la gestión sin cerrar.';
      END IF;
      IF EXISTS (SELECT 1 FROM servicios_educativos.clase_por_hora WHERE estado_operativo = 'ABIERTA'
                  AND lower(COALESCE(estado_registro, 'activo')) = 'activo'
                  AND hora_llegada >= NEW.fecha_inicio AND hora_llegada < NEW.fecha_fin + 1) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_gestion_clases_abiertas',
          MESSAGE = 'Quedan clases abiertas dentro de la gestión: hay que cerrarlas o anularlas primero.';
      END IF;
    ELSIF NEW.estado = 'REABIERTA' AND OLD.estado = 'CERRADA' AND EXISTS (
            SELECT 1 FROM contabilidad.gestion_contable WHERE fecha_inicio > NEW.fecha_fin AND estado = 'CERRADA') THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_gestion_posterior',
        MESSAGE = 'La gestión siguiente ya está cerrada: primero hay que reabrir esa.';
    END IF;
    NEW.version_fila := OLD.version_fila + 1;
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_gestion_transicion BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.gestion_contable
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_gestion_transicion();

-- Con la gestión cerrada tampoco puede quedar abierta una clase suya. Se mira al confirmar: una clase
-- atrasada se registra ya terminada. El turno evita que entre mientras se cierra.
CREATE OR REPLACE FUNCTION contabilidad.fn_clase_en_gestion_cerrada()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(3704, 1);
  IF EXISTS (SELECT 1 FROM servicios_educativos.clase_por_hora c
               JOIN contabilidad.gestion_contable g ON c.hora_llegada >= g.fecha_inicio AND c.hora_llegada < g.fecha_fin + 1
              WHERE c.id_clase = NEW.id_clase AND c.estado_operativo = 'ABIERTA' AND g.estado = 'CERRADA'
                AND lower(COALESCE(c.estado_registro, 'activo')) = 'activo') THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_gestion_cerrada', COLUMN = 'hora_llegada',
      MESSAGE = format('El %s es de una gestión contable cerrada: una clase de ese día no puede quedar abierta.',
        to_char(NEW.hora_llegada, 'DD/MM/YYYY'));
  END IF;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_clase_en_gestion_cerrada ON servicios_educativos.clase_por_hora;
CREATE CONSTRAINT TRIGGER trg_clase_en_gestion_cerrada
  AFTER INSERT OR UPDATE OF hora_llegada, estado_operativo, estado_registro ON servicios_educativos.clase_por_hora
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.estado_operativo = 'ABIERTA')
  EXECUTE FUNCTION contabilidad.fn_clase_en_gestion_cerrada();

-- Al confirmar: cerrada si y solo si tiene un paquete vigente, y el paquete completo o revertido completo.
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_paquete_completo()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_cerrada boolean;
  v_vigente boolean;
BEGIN
  SELECT estado = 'CERRADA', EXISTS (SELECT 1 FROM contabilidad.cierre_gestion c WHERE c.id_gestion = g.id_gestion AND c.estado = 'VIGENTE')
    INTO v_cerrada, v_vigente FROM contabilidad.gestion_contable g WHERE g.id_gestion = NEW.id_gestion;
  IF v_cerrada <> v_vigente OR EXISTS (
       SELECT 1 FROM contabilidad.cierre_gestion c JOIN contabilidad.asiento_de_gestion a USING (id_cierre)
        WHERE c.id_gestion = NEW.id_gestion AND c.estado = 'REVERTIDO' AND a.vigente)
     OR EXISTS (
       SELECT 1 FROM contabilidad.cierre_gestion c
         LEFT JOIN contabilidad.asiento_de_gestion a ON a.id_cierre = c.id_cierre AND a.vigente
        WHERE c.id_gestion = NEW.id_gestion AND c.estado = 'VIGENTE' GROUP BY c.id_cierre
       HAVING COUNT(*) FILTER (WHERE a.clase = 'CIERRE_BALANCE') <> COUNT(*) FILTER (WHERE a.clase = 'APERTURA')
           OR (c.trasladado <> 0) <> (COUNT(*) FILTER (WHERE a.clase = 'TRASLADO') = 1)
           OR ((c.ingresos, c.gastos) <> (0, 0) AND COUNT(*) FILTER (WHERE a.clase = 'CIERRE_RESULTADOS') = 0)) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_gestion_estado',
      MESSAGE = 'El cierre de la gestión quedaría incompleto. No se guardó nada.';
  END IF;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_paquete_completo ON contabilidad.gestion_contable;
CREATE CONSTRAINT TRIGGER trg_paquete_completo AFTER INSERT OR UPDATE ON contabilidad.gestion_contable
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_exigir_paquete_completo();
DROP TRIGGER IF EXISTS trg_paquete_completo ON contabilidad.cierre_gestion;
CREATE CONSTRAINT TRIGGER trg_paquete_completo AFTER INSERT OR UPDATE ON contabilidad.cierre_gestion
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_exigir_paquete_completo();

-- Un asiento de apertura o traslado es de la gestión siguiente: se comprueba la de su paquete.
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_paquete_del_asiento()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM contabilidad.cierre_gestion WHERE id_cierre = NEW.id_cierre AND estado = 'VIGENTE')
     AND NOT EXISTS (SELECT 1 FROM contabilidad.asiento_de_gestion WHERE id_transaccion = NEW.id_transaccion AND vigente) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_gestion_estado',
      MESSAGE = 'El cierre de la gestión quedaría incompleto. No se guardó nada.';
  END IF;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_paquete_completo ON contabilidad.asiento_de_gestion;
CREATE CONSTRAINT TRIGGER trg_paquete_completo AFTER UPDATE ON contabilidad.asiento_de_gestion
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.id_cierre IS NOT NULL)
  EXECUTE FUNCTION contabilidad.fn_exigir_paquete_del_asiento();

-- Un cierre y sus asientos no se editan: lo único que cambia es que se revierten, una vez.
CREATE OR REPLACE FUNCTION contabilidad.fn_proteger_cierre_gestion()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  c_cambia constant text[] := CASE TG_TABLE_NAME WHEN 'cierre_gestion'
    THEN ARRAY['estado', 'reabierto_por', 'reabierto_en', 'motivo_reapertura', 'resultado'] ELSE ARRAY['vigente'] END;
BEGIN
  IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - c_cambia) = (to_jsonb(OLD) - c_cambia)
     AND COALESCE(to_jsonb(OLD)->>'estado', 'VIGENTE') = 'VIGENTE' AND COALESCE((to_jsonb(OLD)->>'vigente')::boolean, true) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_asiento_de_gestion',
    MESSAGE = 'Un cierre de gestión no se edita ni se borra: se deshace reabriendo la gestión.';
END $fn$;
CREATE OR REPLACE TRIGGER trg_proteger_cierre_gestion BEFORE UPDATE OR DELETE ON contabilidad.cierre_gestion
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_proteger_cierre_gestion();
CREATE OR REPLACE TRIGGER trg_proteger_cierre_gestion BEFORE UPDATE OR DELETE ON contabilidad.asiento_de_gestion
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_proteger_cierre_gestion();

DO $do$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['gestion_contable', 'cierre_gestion', 'asiento_de_gestion'] LOOP
    EXECUTE format('CREATE OR REPLACE TRIGGER trg_impedir_vaciado BEFORE TRUNCATE ON contabilidad.%I '
      || 'FOR EACH STATEMENT EXECUTE FUNCTION contabilidad.fn_impedir_vaciado()', t);
    PERFORM seguridad.fn_auditar_tabla(format('contabilidad.%I', t)::regclass);
  END LOOP;
END $do$;
