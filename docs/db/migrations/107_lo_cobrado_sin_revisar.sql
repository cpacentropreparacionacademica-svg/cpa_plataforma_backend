-- 107_lo_cobrado_sin_revisar.sql
-- Propósito:
--   Entre que se cobra (106) y el check de contabilidad pasa un tiempo sin asiento. En ese tiempo lo
--   cobrado queda apartado para que nadie lo cobre, lo gaste ni lo venda otra vez:
--   * la parte de cada deuda que ya se pagó o se rebajó;
--   * el saldo a favor que se usó, y el anticipo que alguien pagó para una clase que no se dictó;
--   * los productos que el alumno ya se llevó.
--
-- Reglas:
--   * Lo comprueba la base al apartar y otra vez al asentar, por cualquier camino.
--   * Una rebaja por autorizar no aparta: todavía no baja la deuda.
--   * El anticipo de una clase es del alumno. Si la clase se cancela, él se retira o la clase se cobra
--     de otra manera, vuelve a estar libre como cualquier saldo a favor.
--   * La clase usa primero su propio anticipo, aunque se haya pagado después de dictarla.
--   * Mientras una clase o un alumno no están, su anticipo se puede gastar en otra cosa. Si vuelven, por
--     el camino que sea, se reengancha solo lo que sigue libre de su propio cobro; el resto queda por pagar. Lo de otro
--     cobro no: ese se puede anular, y la clase quedaría pagada sin dinero detrás.
--
-- Datos: no cambia nada; sin cobros por revisar todo da lo mismo que antes. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.partida_abierta', 'contabilidad.cobro_caja',
  'contabilidad.cobro_caja_renglon', 'contabilidad.rebaja_deuda', 'servicios_educativos.cita', 'servicios_educativos.cita_estudiante'],
  'ACCESS EXCLUSIVE');

-- ── La deuda ─────────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION contabilidad.fn_apartado_partida(p_partida bigint)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT COALESCE((SELECT SUM(r.importe) FROM contabilidad.cobro_caja_renglon r JOIN contabilidad.cobro_caja c USING (id_cobro, version)
                    WHERE r.id_partida = p_partida AND c.estado IN ('POR_REVISAR', 'OBSERVADO')
                      AND c.numero <> contabilidad.fn_documento_en_curso()), 0)
       + COALESCE((SELECT SUM(b.importe) FROM contabilidad.rebaja_deuda b LEFT JOIN contabilidad.cobro_caja c USING (id_cobro)
                    WHERE b.id_partida = p_partida AND b.estado = 'POR_REVISAR'
                      AND contabilidad.fn_documento_en_curso() NOT IN (b.numero, COALESCE(c.numero, b.numero))), 0)
$fn$;
COMMENT ON FUNCTION contabilidad.fn_apartado_partida(bigint) IS
  'Lo que ya se cobró o rebajó de una deuda y contabilidad todavía no revisó. No se puede cobrar otra vez.';

CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_partida_libre(p_partida bigint)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_saldo numeric;
  v_apartado numeric;
  v_tipo text;
BEGIN
  -- Quien llega segundo espera aquí y ve lo que apartó el primero.
  SELECT saldo, entidad_tipo INTO v_saldo, v_tipo FROM contabilidad.partida_abierta WHERE id_partida = p_partida FOR UPDATE;
  v_apartado := contabilidad.fn_apartado_partida(p_partida);
  IF v_tipo <> 'ESTUDIANTE_CXC' OR v_saldo < v_apartado THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_partida_apartada',
      MESSAGE = format('De esa deuda quedan Bs %s y ya hay Bs %s cobrados o rebajados por revisar.', GREATEST(v_saldo, 0), v_apartado);
  END IF;
END $fn$;

-- ── El saldo a favor ─────────────────────────────────────────────────────────────────────

-- Una clase reprogramada es otra cita: su anticipo la sigue.
CREATE OR REPLACE FUNCTION contabilidad.fn_cita_que_sigue(p_cita bigint)
RETURNS bigint LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  WITH RECURSIVE cadena AS (
    SELECT p_cita AS id_cita, 0 AS paso
    UNION ALL SELECT c.id_cita, k.paso + 1 FROM cadena k JOIN servicios_educativos.cita c ON c.id_cita_anterior = k.id_cita
     WHERE c.estado_registro = 'Activo' AND k.paso < 100)
  SELECT id_cita FROM cadena ORDER BY paso DESC, id_cita DESC LIMIT 1
$fn$;
-- Lo que ya no se pudo reenganchar cuando la clase o el alumno volvieron: se había gastado en otra cosa.
CREATE TABLE IF NOT EXISTS contabilidad.anticipo_gastado (
  id_renglon bigint PRIMARY KEY REFERENCES contabilidad.cobro_caja_renglon (id_renglon),
  importe    numeric(12,2) NOT NULL CHECK (importe >= 0),
  momento    timestamptz NOT NULL DEFAULT clock_timestamp()
);
COMMENT ON TABLE contabilidad.anticipo_gastado IS
  'De lo pagado por adelantado para una clase, lo que se gastó mientras ella o el alumno no estaban. Lo escribe la base al volver.';
DO $do$ BEGIN PERFORM seguridad.fn_auditar_tabla('contabilidad.anticipo_gastado'::regclass); END $do$;

-- Anticipos vivos de clases que siguen abiertas para ese alumno. `revisado`: ya está en su cuenta.
CREATE OR REPLACE VIEW contabilidad.v_anticipo_de_clase AS
SELECT c.id_estudiante, i.id_cita, (r.importe - COALESCE(g.importe, 0))::numeric(12,2) AS importe, c.estado = 'REVISADO' AS revisado, c.fecha_contable,
       c.id_transaccion, c.numero, r.id_renglon
  FROM contabilidad.cobro_caja_renglon r
  JOIN contabilidad.cobro_caja c USING (id_cobro, version)
  JOIN servicios_educativos.cita o ON o.id_cita = r.id_cita
  JOIN servicios_educativos.cita i ON i.id_cita = CASE o.estado WHEN 'REPROGRAMADA' THEN contabilidad.fn_cita_que_sigue(o.id_cita) ELSE o.id_cita END
  JOIN servicios_educativos.cita_estudiante a ON a.id_cita = i.id_cita AND a.id_estudiante = c.id_estudiante
  LEFT JOIN contabilidad.anticipo_gastado g ON g.id_renglon = r.id_renglon
 WHERE r.tipo = 'CLASE' AND r.importe > COALESCE(g.importe, 0) AND c.estado <> 'ANULADO' AND i.estado NOT IN ('CANCELADA', 'REPROGRAMADA', 'CONFIRMADA')
   AND i.estado_registro = 'Activo' AND a.estado <> 'RETIRADO';
COMMENT ON VIEW contabilidad.v_anticipo_de_clase IS 'Lo pagado por adelantado para una clase que todavía no se cobró. Queda apartado para ella.';

DROP FUNCTION IF EXISTS contabilidad.fn_saldo_a_favor(bigint, date, bigint);
CREATE OR REPLACE FUNCTION contabilidad.fn_saldo_a_favor(p_estudiante bigint, p_fecha date, p_cita bigint DEFAULT NULL, p_declaracion bigint DEFAULT NULL)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  WITH propia AS (
    SELECT COALESCE(p_cita, (SELECT d.id_cita FROM contabilidad.declaracion_cobro d WHERE d.id_declaracion = p_declaracion)) AS id_cita),
  declarado AS (
    SELECT d.id_cita, a.saldo_a_favor AS importe
      FROM contabilidad.declaracion_alumno a JOIN contabilidad.declaracion_cobro d USING (id_declaracion, version)
     WHERE a.id_estudiante = p_estudiante AND a.saldo_a_favor > 0 AND d.estado IN ('POR_CONFIRMAR', 'OBSERVADA')
       AND d.id_declaracion IS DISTINCT FROM p_declaracion),
  anticipo AS (
    SELECT id_cita, importe, revisado, fecha_contable <= p_fecha AS a_tiempo FROM contabilidad.v_anticipo_de_clase WHERE id_estudiante = p_estudiante)
  -- La propia clase cuenta siempre con su anticipo, aunque esté por revisar o se haya pagado después: lo que
  -- le falte a otra no se lo quita.
  SELECT (COALESCE((SELECT SUM(importe) FROM anticipo WHERE id_cita = (SELECT id_cita FROM propia)), 0) + GREATEST(
    COALESCE((SELECT SUM(p.disponible) FROM contabilidad.fn_partidas_a_favor(p_estudiante) p WHERE p.fecha <= p_fecha), 0)
    -- Lo que apartan las matrículas y los cobros sin revisar.
    - COALESCE((SELECT SUM(importe) FROM declarado WHERE id_cita IS NULL), 0)
    - COALESCE((SELECT SUM(c.saldo_a_favor) FROM contabilidad.cobro_caja c
                 WHERE c.id_estudiante = p_estudiante AND c.saldo_a_favor > 0 AND c.estado IN ('POR_REVISAR', 'OBSERVADO')
                   AND c.numero <> contabilidad.fn_documento_en_curso()), 0)
    -- Cada clase aparta lo que declaró o su anticipo, lo que sea mayor. Lo que aún no entró no se resta.
    - COALESCE((SELECT SUM(x.aparta) FROM (
        SELECT GREATEST(SUM(u.declarado) - SUM(u.por_entrar), SUM(u.entro), 0) AS aparta
          FROM (SELECT id_cita, importe AS declarado, 0 AS por_entrar, 0 AS entro FROM declarado WHERE id_cita IS NOT NULL
                UNION ALL
                SELECT id_cita, 0, CASE WHEN revisado THEN 0 ELSE importe END, CASE WHEN revisado AND a_tiempo THEN importe ELSE 0 END FROM anticipo) u
         WHERE u.id_cita IS DISTINCT FROM (SELECT id_cita FROM propia) GROUP BY u.id_cita) x), 0)
    - COALESCE((SELECT SUM(importe) FROM anticipo WHERE id_cita = (SELECT id_cita FROM propia) AND revisado AND a_tiempo), 0), 0))::numeric(12,2)
$fn$;
COMMENT ON FUNCTION contabilidad.fn_saldo_a_favor(bigint, date, bigint, bigint) IS
  'Lo que un alumno puede usar a esa fecha. Con una clase o una declaración, lo que ellas mismas apartaron no se resta.';

CREATE OR REPLACE FUNCTION contabilidad.fn_saldo_a_favor_sin(p_estudiante bigint, p_fecha date, p_declaracion bigint)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT contabilidad.fn_saldo_a_favor(p_estudiante, p_fecha, NULL, p_declaracion)
$fn$;

DROP FUNCTION IF EXISTS contabilidad.fn_elegir_saldo_a_favor(bigint, date, numeric);
CREATE OR REPLACE FUNCTION contabilidad.fn_elegir_saldo_a_favor(p_estudiante bigint, p_fecha date, p_importe numeric, p_cita bigint DEFAULT NULL)
RETURNS TABLE (id_partida bigint, importe numeric, en_deuda boolean) LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  WITH partidas AS (
    SELECT p.*, COALESCE(a.propio, false) AS propio, CASE WHEN a.propio THEN 0 WHEN a.propio IS NULL THEN 1 ELSE 2 END AS turno,
           -- Un cobro deja una partida por anticipo, pero es un solo dinero: lo de otras clases se resta una vez.
           SUM(p.disponible) OVER (PARTITION BY p.id_transaccion) - COALESCE(a.de_otras, 0) AS libre,
           SUM(p.disponible) OVER (PARTITION BY p.id_transaccion ORDER BY p.id_partida DESC) - p.disponible AS previas
      FROM contabilidad.fn_partidas_a_favor(p_estudiante) p
      -- Primero el anticipo de esta clase; lo pagado por adelantado para otra no se toca.
      LEFT JOIN LATERAL (SELECT bool_or(v.id_cita IS NOT DISTINCT FROM p_cita) AS propio,
                                SUM(v.importe) FILTER (WHERE v.id_cita IS DISTINCT FROM p_cita) AS de_otras FROM contabilidad.v_anticipo_de_clase v
                          WHERE v.id_estudiante = p_estudiante AND v.id_transaccion = p.id_transaccion) a ON true),
  disponibles AS (
    SELECT id_partida, fecha, en_deuda, turno, LEAST(disponible, libre - previas) AS disponible FROM partidas
     WHERE (fecha <= p_fecha OR propio) AND libre > previas)
  SELECT x.id_partida, LEAST(x.disponible, p_importe - x.antes), x.en_deuda
    FROM (SELECT d.*, COALESCE(SUM(d.disponible) OVER (ORDER BY d.turno, d.fecha DESC, d.id_partida DESC
                   ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS antes FROM disponibles d) x
   WHERE x.antes < p_importe
$fn$;

-- Una clase que vuelve (se deshace su cancelación, se devuelve a la bandeja) o un alumno que se vuelve a poner. Se
-- mira antes de guardar: lo que vuelve todavía no aparta nada, y con el turno del alumno nadie gasta mientras tanto.
CREATE OR REPLACE FUNCTION contabilidad.fn_reenganchar_anticipo(p_cita bigint, p_estudiante bigint, p_fecha date)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_renglones bigint[];
  v_puesto numeric := 0;
  v_cobro bigint;
  v_suyo numeric := 0;
  v_queda numeric;
  r record;
BEGIN
  WITH RECURSIVE antes AS (
    SELECT p_cita AS id_cita, 0 AS paso
    UNION ALL SELECT i.id_cita_anterior, a.paso + 1 FROM antes a JOIN servicios_educativos.cita i USING (id_cita)
     WHERE i.id_cita_anterior IS NOT NULL AND a.paso < 100)
  SELECT array_agg(x.id_renglon) INTO v_renglones
    FROM contabilidad.cobro_caja_renglon x JOIN contabilidad.cobro_caja c USING (id_cobro, version)
   WHERE x.tipo = 'CLASE' AND c.id_estudiante = p_estudiante AND x.id_cita IN (SELECT id_cita FROM antes);
  IF v_renglones IS NULL THEN RETURN; END IF;
  -- La misma clave que usa la API (3702, alumno).
  PERFORM pg_advisory_xact_lock(3702, p_estudiante::int);
  FOR r IN
    SELECT x.id_renglon, x.importe, x.id_cobro, GREATEST(p_fecha, c.fecha_contable) AS fecha,
           -- Lo que sigue libre de su propio cobro. Lo de otro queda como saldo libre, a la vista.
           GREATEST(COALESCE((SELECT SUM(p.disponible) FROM contabilidad.fn_partidas_a_favor(p_estudiante) p WHERE p.id_transaccion = c.id_transaccion), 0)
             - COALESCE((SELECT SUM(v.importe) FROM contabilidad.v_anticipo_de_clase v
                          WHERE v.id_estudiante = p_estudiante AND v.id_transaccion = c.id_transaccion), 0), 0) AS suyo
      FROM contabilidad.cobro_caja_renglon x JOIN contabilidad.cobro_caja c USING (id_cobro, version)
     WHERE x.id_renglon = ANY (v_renglones) AND c.estado = 'REVISADO'
       -- Lo que ya está enganchado, por ejemplo a la clase que la reemplazaba, sigue igual.
       AND NOT EXISTS (SELECT 1 FROM contabilidad.v_anticipo_de_clase v WHERE v.id_renglon = x.id_renglon)
     ORDER BY x.id_cobro, x.id_renglon
  LOOP
    -- Dos renglones del mismo cobro se reparten lo suyo.
    IF r.id_cobro IS DISTINCT FROM v_cobro THEN
      v_cobro := r.id_cobro;
      v_suyo := r.suyo;
    END IF;
    v_queda := GREATEST(LEAST(r.importe, contabilidad.fn_saldo_libre_desde(p_estudiante, r.fecha) - v_puesto, v_suyo), 0);
    v_puesto := v_puesto + v_queda;
    v_suyo := v_suyo - v_queda;
    INSERT INTO contabilidad.anticipo_gastado AS g (id_renglon, importe) SELECT r.id_renglon, r.importe - v_queda
     WHERE v_queda < r.importe OR EXISTS (SELECT 1 FROM contabilidad.anticipo_gastado y WHERE y.id_renglon = r.id_renglon)
    ON CONFLICT (id_renglon) DO UPDATE SET importe = EXCLUDED.importe, momento = clock_timestamp() WHERE g.importe <> EXCLUDED.importe;
  END LOOP;
END $fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_vuelve_la_clase()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  PERFORM contabilidad.fn_reenganchar_anticipo(NEW.id_cita, a.id_estudiante, NEW.inicio::date)
     FROM (SELECT id_estudiante FROM servicios_educativos.cita_estudiante WHERE id_cita = NEW.id_cita AND estado <> 'RETIRADO'
            ORDER BY id_estudiante) a;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_vuelve_la_clase BEFORE UPDATE OF estado, estado_registro ON servicios_educativos.cita FOR EACH ROW
  WHEN ((OLD.estado IN ('CANCELADA', 'REPROGRAMADA', 'CONFIRMADA') OR OLD.estado_registro <> 'Activo')
        AND NEW.estado NOT IN ('CANCELADA', 'REPROGRAMADA', 'CONFIRMADA') AND NEW.estado_registro = 'Activo')
  EXECUTE FUNCTION contabilidad.fn_vuelve_la_clase();

-- También al insertar: cada cambio de una clase guarda a sus alumnos con un alta que encuentra su fila. Quien ya
-- estaba no vuelve: sigue con lo que tenía.
CREATE OR REPLACE FUNCTION contabilidad.fn_vuelve_el_alumno()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  IF TG_OP = 'INSERT' AND EXISTS (SELECT 1 FROM servicios_educativos.cita_estudiante a
                                   WHERE a.id_cita = NEW.id_cita AND a.id_estudiante = NEW.id_estudiante AND a.estado <> 'RETIRADO') THEN
    RETURN NEW;
  END IF;
  PERFORM contabilidad.fn_reenganchar_anticipo(c.id_cita, NEW.id_estudiante, c.inicio::date) FROM servicios_educativos.cita c
    WHERE c.id_cita = NEW.id_cita AND c.estado_registro = 'Activo' AND c.estado NOT IN ('CANCELADA', 'REPROGRAMADA', 'CONFIRMADA');
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_vuelve_el_alumno BEFORE INSERT ON servicios_educativos.cita_estudiante FOR EACH ROW
  WHEN (NEW.estado <> 'RETIRADO') EXECUTE FUNCTION contabilidad.fn_vuelve_el_alumno();
CREATE OR REPLACE TRIGGER trg_vuelve_el_alumno_al_cambiar BEFORE UPDATE OF estado ON servicios_educativos.cita_estudiante FOR EACH ROW
  WHEN (OLD.estado = 'RETIRADO' AND NEW.estado <> 'RETIRADO') EXECUTE FUNCTION contabilidad.fn_vuelve_el_alumno();

-- Lo que las clases y matrículas sin confirmar declararon pagado con saldo, sin contar el anticipo de la propia clase.
CREATE OR REPLACE FUNCTION contabilidad.fn_saldo_declarado(p_estudiante bigint)
RETURNS TABLE (id_declaracion bigint, numero text, fecha date, sin_anticipo numeric) LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT d.id_declaracion, d.numero, d.fecha, GREATEST(a.saldo_a_favor - COALESCE((SELECT SUM(v.importe) FROM contabilidad.v_anticipo_de_clase v
           WHERE v.id_cita = d.id_cita AND v.id_estudiante = p_estudiante), 0), 0)
    FROM contabilidad.declaracion_alumno a JOIN contabilidad.declaracion_cobro d USING (id_declaracion, version)
   WHERE a.id_estudiante = p_estudiante AND a.saldo_a_favor > 0 AND d.estado IN ('POR_CONFIRMAR', 'OBSERVADA')
$fn$;

-- Todo lo que entra (en negativo) y lo que ya está pedido del saldo de un alumno, con su fecha.
CREATE OR REPLACE FUNCTION contabilidad.fn_saldo_movido(p_estudiante bigint)
RETURNS TABLE (fecha date, pide numeric) LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT p.fecha, -p.disponible AS pide FROM contabilidad.fn_partidas_a_favor(p_estudiante) p
  UNION ALL SELECT v.fecha_contable, v.importe FROM contabilidad.v_anticipo_de_clase v WHERE v.id_estudiante = p_estudiante AND v.revisado
  UNION ALL SELECT c.fecha, c.saldo_a_favor FROM contabilidad.cobro_caja c
             WHERE c.id_estudiante = p_estudiante AND c.saldo_a_favor > 0 AND c.estado IN ('POR_REVISAR', 'OBSERVADO')
  UNION ALL SELECT s.fecha, s.sin_anticipo FROM contabilidad.fn_saldo_declarado(p_estudiante) s
$fn$;
-- Lo que se puede apartar desde una fecha sin que después falte para lo ya pedido.
CREATE OR REPLACE FUNCTION contabilidad.fn_saldo_libre_desde(p_estudiante bigint, p_fecha date)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT GREATEST(COALESCE(MIN(x.hay), 0), 0) FROM (
    SELECT -SUM(SUM(m.pide)) OVER (ORDER BY GREATEST(m.fecha, p_fecha)) AS hay
      -- Ese mismo día también cuenta, aunque no haya entrado nada hasta entonces.
      FROM (SELECT * FROM contabilidad.fn_saldo_movido(p_estudiante) UNION ALL SELECT p_fecha, 0) m GROUP BY GREATEST(m.fecha, p_fecha)) x
$fn$;
-- Lo que ya prometieron las clases declaradas, los anticipos y los cobros, contra lo que hay. `falta`: lo que no
-- alcanza para lo prometido hasta esa fecha. Un cobro no se anula ni se corrige si con eso le falta a una clase.
CREATE OR REPLACE FUNCTION contabilidad.fn_saldo_sin_respaldo(p_estudiante bigint)
RETURNS TABLE (fecha date, falta numeric) LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT m.fecha, GREATEST(SUM(SUM(m.pide)) OVER (ORDER BY m.fecha), 0) FROM contabilidad.fn_saldo_movido(p_estudiante) m GROUP BY m.fecha
$fn$;

-- ── Al asentar, por cualquier camino ─────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION contabilidad.fn_respetar_apartado()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_saldo constant numeric := NEW.importe - NEW.aplicado;
  v_apartado numeric;
  v_total numeric;
  v_numeros text;
BEGIN
  IF NEW.entidad_tipo = 'ESTUDIANTE_CXC' AND NEW.importe > 0 THEN
    v_apartado := contabilidad.fn_apartado_partida(NEW.id_partida);
    IF v_saldo >= v_apartado THEN RETURN NEW; END IF;
    SELECT string_agg(DISTINCT x.numero, ', ') INTO v_numeros FROM (
      SELECT c.numero FROM contabilidad.cobro_caja c JOIN contabilidad.cobro_caja_renglon r USING (id_cobro, version)
       WHERE r.id_partida = NEW.id_partida AND c.estado IN ('POR_REVISAR', 'OBSERVADO')
      UNION ALL SELECT b.numero FROM contabilidad.rebaja_deuda b WHERE b.id_partida = NEW.id_partida AND b.estado = 'POR_REVISAR') x;
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_partida_apartada',
      MESSAGE = format('De esa deuda ya hay Bs %s por revisar en %s. Revisa o anula primero ese documento.', v_apartado, v_numeros);
  END IF;
  SELECT COALESCE(SUM(c.saldo_a_favor), 0), string_agg(c.numero, ', ') INTO v_apartado, v_numeros FROM contabilidad.cobro_caja c
   WHERE c.id_estudiante = NEW.id_estudiante AND c.saldo_a_favor > 0 AND c.estado IN ('POR_REVISAR', 'OBSERVADO')
     AND c.numero <> contabilidad.fn_documento_en_curso();
  IF v_apartado = 0 THEN RETURN NEW; END IF;
  SELECT COALESCE(SUM(p.disponible) FILTER (WHERE p.id_partida <> NEW.id_partida), 0) + abs(v_saldo) INTO v_total
    FROM contabilidad.fn_partidas_a_favor(NEW.id_estudiante) p;
  IF v_total < v_apartado THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_saldo_apartado',
      MESSAGE = format('Ese saldo a favor ya se usó en %s, que está por revisar. Revisa o anula primero ese cobro.', v_numeros);
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_respetar_apartado BEFORE UPDATE OF aplicado ON contabilidad.partida_abierta
  FOR EACH ROW WHEN (NEW.id_estudiante IS NOT NULL AND abs(NEW.importe - NEW.aplicado) < abs(OLD.importe - OLD.aplicado))
  EXECUTE FUNCTION contabilidad.fn_respetar_apartado();

-- Igual que en la 070, salvo que lo automático no toca lo apartado.
CREATE OR REPLACE FUNCTION contabilidad.fn_partida_registrar(p_movimiento contabilidad.transaccion_movimiento_cuenta, p_estricto boolean)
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
        -- Lo que ya se cobró y está por revisar no se cancela otra vez: si no alcanza, queda a favor.
        v_parte := LEAST(p.saldo - CASE v_titular.entidad_tipo WHEN 'ESTUDIANTE_CXC' THEN contabilidad.fn_apartado_partida(p.id_partida) ELSE 0 END, v_resto);
        CONTINUE WHEN v_parte <= 0;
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

-- ── Las existencias ──────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION inventario.fn_apartado(p_bien bigint)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT COALESCE(SUM(r.cantidad), 0) FROM contabilidad.cobro_caja_renglon r JOIN contabilidad.cobro_caja c USING (id_cobro, version)
   WHERE r.id_bien = p_bien AND c.estado IN ('POR_REVISAR', 'OBSERVADO') AND c.numero <> contabilidad.fn_documento_en_curso()
$fn$;
COMMENT ON FUNCTION inventario.fn_apartado(bigint) IS 'Unidades ya vendidas en cobros por revisar: siguen en libros, pero no se venden otra vez.';

CREATE OR REPLACE FUNCTION inventario.fn_exigir_sin_apartar(p_bien bigint)
RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE
  v_apartado constant numeric := inventario.fn_apartado(p_bien);
  v_nombre text;
  v_hay numeric;
BEGIN
  IF v_apartado = 0 THEN RETURN; END IF;
  SELECT s.nombre, s.cantidad_disponible INTO v_nombre, v_hay FROM inventario.v_stock_bien s
   WHERE s.id_bien = p_bien AND (s.controla_inventario_loteable OR s.controla_inventario_no_loteable);
  IF v_hay < v_apartado THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_stock_apartado', COLUMN = 'cantidad',
      MESSAGE = format('De %s hay %s y ya se vendieron %s que están por revisar.', v_nombre, trim_scale(v_hay), trim_scale(v_apartado));
  END IF;
END $fn$;

CREATE OR REPLACE FUNCTION inventario.fn_exigir_existencias(p_bien bigint, p_lote bigint)
RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE
  v_nombre text;
  v_saldo numeric;
BEGIN
  SELECT b.nombre INTO v_nombre FROM inventario.bien b
   WHERE b.id_bien = p_bien AND (b.controla_inventario_loteable OR b.controla_inventario_no_loteable);
  IF NOT FOUND THEN RETURN; END IF;
  v_saldo := inventario.fn_saldo_existencias(p_bien, p_lote);
  IF v_saldo < 0 THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514', CONSTRAINT = 'ck_stock_no_negativo', COLUMN = 'cantidad',
      MESSAGE = format('Stock insuficiente de %s: la operación dejaría el saldo en %s.', v_nombre, trim_scale(v_saldo));
  END IF;
  PERFORM inventario.fn_exigir_sin_apartar(p_bien);
END $fn$;

-- ── Al apartar ───────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION contabilidad.fn_cobro_apartar()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_resto numeric;
BEGIN
  IF NEW.id_partida IS NOT NULL THEN
    PERFORM contabilidad.fn_exigir_partida_libre(NEW.id_partida);
  ELSIF NEW.id_bien IS NOT NULL THEN
    PERFORM 1 FROM inventario.bien WHERE id_bien = NEW.id_bien FOR NO KEY UPDATE;
    PERFORM inventario.fn_exigir_sin_apartar(NEW.id_bien);
  ELSIF NEW.id_castigo IS NOT NULL THEN
    SELECT g.importe INTO v_resto FROM contabilidad.castigo_deuda g WHERE g.id_castigo = NEW.id_castigo AND g.estado = 'APROBADO' FOR UPDATE;
    v_resto := v_resto - (SELECT SUM(r.importe) FROM contabilidad.cobro_caja_renglon r JOIN contabilidad.cobro_caja c USING (id_cobro, version)
                           WHERE r.id_castigo = NEW.id_castigo AND c.estado <> 'ANULADO');
    IF v_resto IS NULL OR v_resto < 0 THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_castigo_cobrado', MESSAGE = 'De esa deuda castigada ya no queda tanto por cobrar.';
    END IF;
  END IF;
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_cobro_apartar AFTER INSERT ON contabilidad.cobro_caja_renglon
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_cobro_apartar();

CREATE OR REPLACE FUNCTION contabilidad.fn_rebaja_apartar()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  PERFORM contabilidad.fn_exigir_partida_libre(NEW.id_partida);
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_rebaja_apartar AFTER INSERT OR UPDATE OF estado ON contabilidad.rebaja_deuda
  FOR EACH ROW WHEN (NEW.estado = 'POR_REVISAR') EXECUTE FUNCTION contabilidad.fn_rebaja_apartar();
