-- 070_partidas_abiertas.sql
-- Propósito:
--   1. Cada asiento recibe su número AS-AAAA-NNNN, correlativo por gestión y sin huecos.
--   2. Partidas abiertas: qué documento originó cada saldo por cobrar o por pagar y con qué se
--      fue cancelando. Es el auxiliar de cuatro cuentas de control:
--        ESTUDIANTE_CXC      lo que debe un alumno
--        ESTUDIANTE_A_FAVOR  lo que un alumno pagó de más: el centro se lo debe (pasivo)
--        TUTOR_CXC           el efectivo que un tutor declaró y no entregó
--        TUTOR_CXP           lo que se debe a un tutor
--
-- El auxiliar no se escribe aparte: lo escribe el propio mayor. Un trigger convierte cada
-- movimiento de esas cuentas en una partida o en su cancelación, venga de la bandeja, del parte
-- de clases, de un asiento manual o de una anulación. Nadie más puede escribir en estas tablas.
-- Por eso auxiliar y mayor no se separan.
--
-- Reglas:
--   * un cobro cancela las partidas que indique quien lo registra; sin indicarlas, las más antiguas;
--   * lo que un cobro deja de más va a la cuenta ESTUDIANTE_A_FAVOR porque alguien lo confirmó. Lo que
--     sobra en una cuenta por cobrar, por un asiento manual, queda como partida negativa. De los dos
--     se usa cuando alguien lo elige (`cpa.partidas`, `cpa.partidas_a_favor`), y anular ese uso lo devuelve;
--   * de ESTUDIANTE_A_FAVOR no se saca más de lo que hay;
--   * al anular el documento que originó una partida, ésta debe estar sin cobros; si los tiene,
--     se anula antes el cobro. Al anular un cobro, las partidas vuelven a deber lo que debían.
--
-- Datos: recorre los asientos existentes en orden y crea sus partidas y números. No modifica
-- ningún asiento. Un saldo en una cuenta sin titular (1.1.02.01.001) no es de nadie: no genera
-- partidas y el informe de cuadre lo muestra aparte. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.transaccion', 'contabilidad.transaccion_movimiento_cuenta',
  'contabilidad.cuenta', 'contabilidad.cuenta_asignacion', 'persona.persona_estudiante', 'persona.persona_tutor'], 'SHARE ROW EXCLUSIVE');

-- ── Número de asiento ────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS contabilidad.asiento_numero (
  id_transaccion bigint PRIMARY KEY REFERENCES contabilidad.transaccion (id_transaccion) ON DELETE CASCADE,
  numero         varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^AS-[0-9]{4}-[0-9]{4,}$')
);
COMMENT ON TABLE contabilidad.asiento_numero IS
  'Número correlativo de cada asiento. Aparte porque la cabecera no se edita y el número se asigna al final.';

INSERT INTO contabilidad.asiento_numero (id_transaccion, numero)
SELECT t.id_transaccion, infraestructura.fn_siguiente_numero('AS', t.fecha_transaccion)
  FROM (SELECT id_transaccion, fecha_transaccion FROM contabilidad.transaccion x
         WHERE NOT EXISTS (SELECT 1 FROM contabilidad.asiento_numero n WHERE n.id_transaccion = x.id_transaccion)
         ORDER BY id_transaccion) t;

-- Diferido: el correlativo bloquea a los demás asientos de la gestión, y así lo hace solo un
-- instante al terminar. Quien necesite el número antes de responder fuerza la restricción.
CREATE OR REPLACE FUNCTION contabilidad.fn_numerar_asiento()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  INSERT INTO contabilidad.asiento_numero (id_transaccion, numero)
  SELECT t.id_transaccion, infraestructura.fn_siguiente_numero('AS', t.fecha_transaccion)
    FROM contabilidad.transaccion t WHERE t.id_transaccion = NEW.id_transaccion;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_numerar_asiento ON contabilidad.transaccion;
CREATE CONSTRAINT TRIGGER trg_numerar_asiento AFTER INSERT ON contabilidad.transaccion
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_numerar_asiento();

-- ── Partidas ─────────────────────────────────────────────────────────────────────────────

ALTER TABLE contabilidad.cuenta_asignacion DROP CONSTRAINT IF EXISTS ck_cuenta_asignacion_entidad_tipo;
ALTER TABLE contabilidad.cuenta_asignacion ADD CONSTRAINT ck_cuenta_asignacion_entidad_tipo CHECK (entidad_tipo = ANY (ARRAY[
  'ESTUDIANTE_CXC', 'ESTUDIANTE_A_FAVOR', 'ESTUDIANTE_PAQUETE_DIFERIDO', 'TUTOR_CXC', 'TUTOR_CXP', 'EMPLEADO_CXP', 'PROVEEDOR_CXP',
  'SUCURSAL', 'TIENDA', 'BIEN', 'DEUDA', 'DEPARTAMENTO']::text[])) NOT VALID;

CREATE TABLE IF NOT EXISTS contabilidad.partida_abierta (
  id_partida     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entidad_tipo   text NOT NULL CHECK (entidad_tipo = ANY (ARRAY['ESTUDIANTE_CXC', 'ESTUDIANTE_A_FAVOR', 'TUTOR_CXC', 'TUTOR_CXP']::text[])),
  id_estudiante  bigint REFERENCES persona.persona_estudiante (id_persona),
  id_tutor       bigint REFERENCES persona.persona_tutor (id_tutor),
  id_cuenta      bigint NOT NULL REFERENCES contabilidad.cuenta (id_cuenta),
  id_transaccion bigint NOT NULL REFERENCES contabilidad.transaccion (id_transaccion) ON DELETE CASCADE,
  id_movimiento  bigint NOT NULL UNIQUE,
  fecha          date NOT NULL,
  importe        numeric(14,2) NOT NULL CHECK (importe <> 0),
  aplicado       numeric(14,2) NOT NULL DEFAULT 0,
  saldo          numeric(14,2) GENERATED ALWAYS AS (importe - aplicado) STORED,
  CONSTRAINT ck_partida_titular CHECK (CASE WHEN entidad_tipo IN ('ESTUDIANTE_CXC', 'ESTUDIANTE_A_FAVOR')
    THEN id_estudiante IS NOT NULL AND id_tutor IS NULL ELSE id_tutor IS NOT NULL AND id_estudiante IS NULL END),
  CONSTRAINT ck_partida_saldo CHECK (CASE WHEN importe > 0 THEN aplicado BETWEEN 0 AND importe
                                          ELSE aplicado BETWEEN importe AND 0 END)
);
COMMENT ON TABLE contabilidad.partida_abierta IS
  'Saldo por documento de las cuentas de alumnos y tutores. La escribe el mayor. Importe negativo: saldo a favor en una cuenta por cobrar.';
CREATE INDEX IF NOT EXISTS ix_partida_abierta_cuenta ON contabilidad.partida_abierta (id_cuenta, fecha, id_partida);
CREATE INDEX IF NOT EXISTS ix_partida_abierta_pendiente ON contabilidad.partida_abierta (entidad_tipo, id_cuenta) WHERE saldo <> 0;
CREATE INDEX IF NOT EXISTS ix_partida_abierta_transaccion ON contabilidad.partida_abierta (id_transaccion);

CREATE TABLE IF NOT EXISTS contabilidad.partida_aplicacion (
  id_aplicacion  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_partida     bigint NOT NULL REFERENCES contabilidad.partida_abierta (id_partida) ON DELETE CASCADE,
  id_transaccion bigint NOT NULL REFERENCES contabilidad.transaccion (id_transaccion) ON DELETE CASCADE,
  id_movimiento  bigint NOT NULL,
  fecha          date NOT NULL,
  importe        numeric(14,2) NOT NULL CHECK (importe <> 0)
);
COMMENT ON TABLE contabilidad.partida_aplicacion IS
  'Con qué se canceló cada partida. Un importe de signo contrario deshace una cancelación anterior.';
CREATE INDEX IF NOT EXISTS ix_partida_aplicacion_partida ON contabilidad.partida_aplicacion (id_partida);
CREATE INDEX IF NOT EXISTS ix_partida_aplicacion_transaccion ON contabilidad.partida_aplicacion (id_transaccion);

CREATE OR REPLACE FUNCTION contabilidad.fn_partida_aplicar(
  p_partida bigint, p_transaccion bigint, p_movimiento bigint, p_fecha date, p_importe numeric)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  INSERT INTO contabilidad.partida_aplicacion (id_partida, id_transaccion, id_movimiento, fecha, importe)
  VALUES (p_partida, p_transaccion, p_movimiento, p_fecha, p_importe);
  UPDATE contabilidad.partida_abierta SET aplicado = aplicado + p_importe WHERE id_partida = p_partida;
END $fn$;

-- Lo vigente que usó una partida: signo 1, lo que la cobró; -1, lo que gastó ese saldo a favor.
-- La 079, cuando ya existen los documentos de cobro, los nombra en lugar de sus asientos.
CREATE OR REPLACE FUNCTION contabilidad.fn_partida_usada_en(p_partida bigint, p_signo integer)
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT string_agg('el asiento ' || COALESCE(n.numero, s.id_transaccion::text), ', ' ORDER BY s.id_transaccion)
    FROM (SELECT a.id_transaccion FROM contabilidad.partida_aplicacion a JOIN contabilidad.transaccion t USING (id_transaccion)
           WHERE a.id_partida = p_partida AND sign(a.importe) = p_signo
             AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = t.id_transaccion)
           GROUP BY 1) s LEFT JOIN contabilidad.asiento_numero n USING (id_transaccion)
$fn$;

-- `p_estricto` falso solo al recorrer la historia: ahí no se rechaza lo que ya ocurrió.
CREATE OR REPLACE FUNCTION contabilidad.fn_partida_registrar(
  p_movimiento contabilidad.transaccion_movimiento_cuenta, p_estricto boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_titular record;
  v_asiento record;
  v_resto numeric;
  v_parte numeric;
  v_elegidas jsonb := COALESCE(NULLIF(current_setting('cpa.partidas', true), ''), '{}')::jsonb;
  v_a_favor jsonb := COALESCE(NULLIF(current_setting('cpa.partidas_a_favor', true), ''), '{}')::jsonb;
  p record;
BEGIN
  SELECT a.entidad_tipo, a.id_persona_estudiante, a.id_persona_tutor INTO v_titular
    FROM contabilidad.cuenta_asignacion a
   WHERE a.id_cuenta = p_movimiento.id_cuenta AND a.entidad_tipo IN ('ESTUDIANTE_CXC', 'ESTUDIANTE_A_FAVOR', 'TUTOR_CXC', 'TUTOR_CXP')
     AND num_nonnulls(a.id_persona_estudiante, a.id_persona_tutor) = 1
   ORDER BY a.prioridad, a.id_cuenta_asignacion LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;

  SELECT t.id_transaccion, t.fecha_transaccion AS fecha, t.id_transaccion_revertida AS revertida INTO v_asiento
    FROM contabilidad.transaccion t WHERE t.id_transaccion = p_movimiento.id_transaccion;

  -- Positivo: aumenta lo pendiente. Negativo: lo cancela.
  v_resto := CASE WHEN v_titular.entidad_tipo IN ('TUTOR_CXP', 'ESTUDIANTE_A_FAVOR') THEN p_movimiento.haber - p_movimiento.debe
                  ELSE p_movimiento.debe - p_movimiento.haber END;

  IF v_resto > 0 THEN
    IF v_asiento.revertida IS NOT NULL THEN
      -- Se anula un cobro: las partidas que canceló vuelven a deber.
      FOR p IN
        SELECT a.id_partida, SUM(a.importe) AS importe
          FROM contabilidad.partida_aplicacion a JOIN contabilidad.partida_abierta b USING (id_partida)
         WHERE b.id_cuenta = p_movimiento.id_cuenta AND b.importe > 0
           AND a.id_transaccion IN (v_asiento.revertida, v_asiento.id_transaccion)
         GROUP BY a.id_partida HAVING SUM(a.importe) > 0 ORDER BY a.id_partida
      LOOP
        EXIT WHEN v_resto = 0;
        v_parte := LEAST(p.importe, v_resto);
        PERFORM contabilidad.fn_partida_aplicar(p.id_partida, v_asiento.id_transaccion, p_movimiento.id_movimiento, v_asiento.fecha, -v_parte);
        v_resto := v_resto - v_parte;
      END LOOP;
      -- Y el saldo a favor que dejó desaparece.
      FOR p IN SELECT id_partida, saldo, aplicado FROM contabilidad.partida_abierta
                WHERE id_cuenta = p_movimiento.id_cuenta AND id_transaccion = v_asiento.revertida AND importe < 0
                ORDER BY id_partida FOR UPDATE LOOP
        EXIT WHEN v_resto = 0;
        IF p_estricto AND p.aplicado < 0 AND NOT EXISTS (
             SELECT 1 FROM contabilidad.partida_aplicacion a
              WHERE a.id_partida = p.id_partida AND a.id_transaccion = v_asiento.id_transaccion) THEN
          RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_partida_con_cobros',
            MESSAGE = format('De este saldo a favor ya se usaron Bs %s en %s. Anula primero ese documento.', -p.aplicado,
              contabilidad.fn_partida_usada_en(p.id_partida, -1));
        END IF;
        v_parte := LEAST(-p.saldo, v_resto);
        CONTINUE WHEN v_parte <= 0;
        PERFORM contabilidad.fn_partida_aplicar(p.id_partida, v_asiento.id_transaccion, p_movimiento.id_movimiento, v_asiento.fecha, -v_parte);
        v_resto := v_resto - v_parte;
      END LOOP;
    ELSE
      -- El saldo a favor que se eligió usar. Lo que este mismo asiento ya tomó no se toma otra vez.
      FOR p IN SELECT b.id_partida, -b.saldo AS disponible, e.value::numeric + COALESCE((
                        SELECT SUM(a.importe) FROM contabilidad.partida_aplicacion a
                         WHERE a.id_partida = b.id_partida AND a.id_transaccion = v_asiento.id_transaccion), 0) AS importe
                 FROM jsonb_each_text(v_a_favor) e JOIN contabilidad.partida_abierta b ON b.id_partida = e.key::bigint
                WHERE b.id_cuenta = p_movimiento.id_cuenta AND b.importe < 0
                ORDER BY b.fecha, b.id_partida FOR UPDATE OF b LOOP
        EXIT WHEN v_resto = 0;
        CONTINUE WHEN p.importe <= 0;
        IF p.importe > p.disponible THEN
          RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_saldo_a_favor',
            MESSAGE = format('De ese saldo a favor quedan Bs %s. No se guardó nada.', p.disponible);
        END IF;
        v_parte := LEAST(p.importe, v_resto);
        PERFORM contabilidad.fn_partida_aplicar(p.id_partida, v_asiento.id_transaccion, p_movimiento.id_movimiento, v_asiento.fecha, -v_parte);
        v_resto := v_resto - v_parte;
      END LOOP;
    END IF;
  ELSE
    v_resto := -v_resto;
    IF v_asiento.revertida IS NOT NULL THEN
      -- Se anula el documento que originó la partida.
      FOR p IN SELECT id_partida, saldo, aplicado FROM contabilidad.partida_abierta
                WHERE id_cuenta = p_movimiento.id_cuenta AND id_transaccion = v_asiento.revertida AND importe > 0
                ORDER BY id_partida FOR UPDATE LOOP
        EXIT WHEN v_resto = 0;
        IF p_estricto AND p.aplicado > 0 AND NOT EXISTS (
             SELECT 1 FROM contabilidad.partida_aplicacion a
              WHERE a.id_partida = p.id_partida AND a.id_transaccion = v_asiento.id_transaccion) THEN
          RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_partida_con_cobros',
            MESSAGE = format(CASE v_titular.entidad_tipo
                WHEN 'ESTUDIANTE_A_FAVOR' THEN 'De este saldo a favor ya se usaron Bs %s en %s. Anula primero ese documento.'
                WHEN 'TUTOR_CXP' THEN 'Sobre este saldo ya se registró un pago de Bs %s en %s. Anula primero ese documento.'
                ELSE 'Sobre este saldo ya se registró un cobro de Bs %s en %s. Anula primero ese documento.' END, p.aplicado,
              contabilidad.fn_partida_usada_en(p.id_partida, 1));
        END IF;
        v_parte := LEAST(p.saldo, v_resto);
        CONTINUE WHEN v_parte <= 0;
        PERFORM contabilidad.fn_partida_aplicar(p.id_partida, v_asiento.id_transaccion, p_movimiento.id_movimiento, v_asiento.fecha, v_parte);
        v_resto := v_resto - v_parte;
      END LOOP;
      -- Se anula el uso de un saldo a favor: vuelve a estar disponible.
      FOR p IN
        SELECT a.id_partida, -SUM(a.importe) AS importe
          FROM contabilidad.partida_aplicacion a JOIN contabilidad.partida_abierta b USING (id_partida)
         WHERE b.id_cuenta = p_movimiento.id_cuenta AND b.importe < 0
           AND a.id_transaccion IN (v_asiento.revertida, v_asiento.id_transaccion)
         GROUP BY a.id_partida HAVING SUM(a.importe) < 0 ORDER BY a.id_partida
      LOOP
        EXIT WHEN v_resto = 0;
        v_parte := LEAST(p.importe, v_resto);
        PERFORM contabilidad.fn_partida_aplicar(p.id_partida, v_asiento.id_transaccion, p_movimiento.id_movimiento, v_asiento.fecha, v_parte);
        v_resto := v_resto - v_parte;
      END LOOP;
    ELSE
      FOR p IN SELECT b.id_partida, LEAST(b.saldo, e.value::numeric) AS importe
                 FROM jsonb_each_text(v_elegidas) e JOIN contabilidad.partida_abierta b ON b.id_partida = e.key::bigint
                WHERE b.id_cuenta = p_movimiento.id_cuenta AND b.saldo > 0
                ORDER BY b.fecha, b.id_partida FOR UPDATE OF b LOOP
        v_parte := LEAST(p.importe, v_resto);
        CONTINUE WHEN v_parte <= 0;
        PERFORM contabilidad.fn_partida_aplicar(p.id_partida, v_asiento.id_transaccion, p_movimiento.id_movimiento, v_asiento.fecha, v_parte);
        v_resto := v_resto - v_parte;
      END LOOP;
    END IF;
    IF v_resto > 0 THEN
      FOR p IN SELECT id_partida, saldo FROM contabilidad.partida_abierta
                WHERE id_cuenta = p_movimiento.id_cuenta AND saldo > 0 ORDER BY fecha, id_partida FOR UPDATE LOOP
        EXIT WHEN v_resto = 0;
        v_parte := LEAST(p.saldo, v_resto);
        PERFORM contabilidad.fn_partida_aplicar(p.id_partida, v_asiento.id_transaccion, p_movimiento.id_movimiento, v_asiento.fecha, v_parte);
        v_resto := v_resto - v_parte;
      END LOOP;
    END IF;
    IF v_resto > 0 AND p_estricto AND v_titular.entidad_tipo = 'ESTUDIANTE_A_FAVOR' THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_saldo_a_favor',
        MESSAGE = format('El alumno no tiene tanto a favor: faltan Bs %s. No se guardó nada.', v_resto);
    END IF;
    v_resto := -v_resto;
  END IF;

  IF v_resto <> 0 THEN
    INSERT INTO contabilidad.partida_abierta (entidad_tipo, id_estudiante, id_tutor, id_cuenta, id_transaccion, id_movimiento, fecha, importe)
    VALUES (v_titular.entidad_tipo, v_titular.id_persona_estudiante, v_titular.id_persona_tutor, p_movimiento.id_cuenta,
            v_asiento.id_transaccion, p_movimiento.id_movimiento, v_asiento.fecha, v_resto);
  END IF;
END $fn$;

-- Los movimientos que una cuenta tuvo antes de tener titular, en su orden.
CREATE OR REPLACE FUNCTION contabilidad.fn_partidas_reconstruir(p_cuenta bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  m contabilidad.transaccion_movimiento_cuenta;
BEGIN
  IF EXISTS (SELECT 1 FROM contabilidad.partida_abierta WHERE id_cuenta = p_cuenta) THEN RETURN; END IF;
  FOR m IN SELECT x.* FROM contabilidad.transaccion_movimiento_cuenta x JOIN contabilidad.transaccion t USING (id_transaccion)
            WHERE x.id_cuenta = p_cuenta AND lower(COALESCE(x.estado_registro, 'activo')) = 'activo'
              AND lower(COALESCE(t.estado_registro, 'activo')) = 'activo'
            ORDER BY t.fecha_transaccion, t.id_transaccion, x.id_movimiento LOOP
    PERFORM contabilidad.fn_partida_registrar(m, false);
  END LOOP;
END $fn$;

SELECT contabilidad.fn_partidas_reconstruir(c.id_cuenta)
  FROM (SELECT DISTINCT id_cuenta FROM contabilidad.cuenta_asignacion
         WHERE entidad_tipo IN ('ESTUDIANTE_CXC', 'ESTUDIANTE_A_FAVOR', 'TUTOR_CXC', 'TUTOR_CXP') ORDER BY 1) c;

CREATE OR REPLACE FUNCTION contabilidad.fn_movimiento_a_partida()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  PERFORM contabilidad.fn_partida_registrar(NEW, true);
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_movimiento_a_partida AFTER INSERT ON contabilidad.transaccion_movimiento_cuenta
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_movimiento_a_partida();

CREATE OR REPLACE FUNCTION contabilidad.fn_titular_a_partidas()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  IF NEW.entidad_tipo IN ('ESTUDIANTE_CXC', 'ESTUDIANTE_A_FAVOR', 'TUTOR_CXC', 'TUTOR_CXP') THEN
    PERFORM contabilidad.fn_partidas_reconstruir(NEW.id_cuenta);
  END IF;
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_titular_a_partidas AFTER INSERT OR UPDATE OF id_cuenta, entidad_tipo ON contabilidad.cuenta_asignacion
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_titular_a_partidas();

-- Solo se escribe desde el trigger del mayor: con profundidad 1 es alguien escribiendo a mano.
CREATE OR REPLACE FUNCTION contabilidad.fn_solo_desde_el_mayor()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  IF pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_auxiliar_derivado',
      MESSAGE = 'Este saldo sale de los asientos: se corrige con un documento, no editándolo.';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $fn$;
CREATE OR REPLACE TRIGGER trg_solo_desde_el_mayor BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.partida_abierta
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_solo_desde_el_mayor();
CREATE OR REPLACE TRIGGER trg_solo_desde_el_mayor BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.partida_aplicacion
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_solo_desde_el_mayor();
CREATE OR REPLACE TRIGGER trg_solo_desde_el_mayor BEFORE INSERT OR UPDATE OR DELETE ON contabilidad.asiento_numero
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_solo_desde_el_mayor();

REVOKE ALL ON FUNCTION contabilidad.fn_partida_aplicar(bigint, bigint, bigint, date, numeric),
  contabilidad.fn_partida_registrar(contabilidad.transaccion_movimiento_cuenta, boolean),
  contabilidad.fn_partidas_reconstruir(bigint) FROM PUBLIC;

SELECT seguridad.fn_auditar_tabla(format('contabilidad.%I', t)::regclass)
  FROM unnest(ARRAY['asiento_numero', 'partida_abierta', 'partida_aplicacion']) AS t;
