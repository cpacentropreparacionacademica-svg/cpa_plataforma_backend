-- 120_pagar_lo_que_espera_confirmacion.sql
-- Propósito:
--   «Cobra ya, check después» también para lo que se debe de una clase o una matrícula que contabilidad todavía no
--   confirmó. Hasta ahora esa deuda no existía para caja: ni se veía ni se podía pagar.
--
-- Reglas:
--   * Lo que se paga es un anticipo de esa clase o de esa matrícula, con las reglas de la 107. Al confirmarla cubre
--     lo que debía; si se confirma por menos, el resto queda a favor, y si es por más, la diferencia como deuda.
--   * El de una clase la sigue a ella. El de una matrícula o de una cancelación tardía es un anticipo con su
--     declaración: vale mientras esté por confirmar. Si se retira, el dinero queda a favor.
--   * Donde se pide la clase de un anticipo, una matrícula, que no tiene, va con su declaración en negativo.
--
-- Datos: no cambia nada. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.cobro_caja', 'contabilidad.cobro_caja_renglon',
  'contabilidad.declaracion_cobro'], 'ACCESS EXCLUSIVE');

ALTER TABLE contabilidad.cobro_caja_renglon
  ADD COLUMN IF NOT EXISTS id_declaracion bigint REFERENCES contabilidad.declaracion_cobro (id_declaracion),
  ADD COLUMN IF NOT EXISTS saldo_declarado numeric(12,2);
ALTER TABLE contabilidad.cobro_caja_renglon DROP CONSTRAINT IF EXISTS ck_cobro_renglon_declaracion;
ALTER TABLE contabilidad.cobro_caja_renglon
  ADD CONSTRAINT ck_cobro_renglon_declaracion CHECK ((id_declaracion IS NULL) = (saldo_declarado IS NULL) AND (id_declaracion IS NULL OR tipo IN ('CLASE', 'ANTICIPO')));
COMMENT ON COLUMN contabilidad.cobro_caja_renglon.id_declaracion IS
  'La clase, la matrícula o la cancelación tardía sin confirmar cuya deuda se paga con este anticipo.';
COMMENT ON COLUMN contabilidad.cobro_caja_renglon.saldo_declarado IS
  'Cuánto pagaba esa declaración con saldo a favor antes de este pago. Lo que después suba ya es este dinero.';
CREATE INDEX IF NOT EXISTS ix_cobro_renglon_declaracion ON contabilidad.cobro_caja_renglon (id_declaracion) WHERE id_declaracion IS NOT NULL;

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
   AND i.estado_registro = 'Activo' AND a.estado <> 'RETIRADO'
UNION ALL
SELECT c.id_estudiante, COALESCE(d.id_cita, -d.id_declaracion), (r.importe - COALESCE(g.importe, 0))::numeric(12,2), c.estado = 'REVISADO', c.fecha_contable,
       c.id_transaccion, c.numero, r.id_renglon
  FROM contabilidad.cobro_caja_renglon r
  JOIN contabilidad.cobro_caja c USING (id_cobro, version)
  JOIN contabilidad.declaracion_cobro d ON d.id_declaracion = r.id_declaracion
  LEFT JOIN contabilidad.anticipo_gastado g ON g.id_renglon = r.id_renglon
 WHERE r.tipo = 'ANTICIPO' AND r.importe > COALESCE(g.importe, 0) AND c.estado <> 'ANULADO' AND d.estado IN ('POR_CONFIRMAR', 'OBSERVADA');

-- Lo que cada declaración abierta paga con dinero a favor: lo que declaró y lo que después se pagó en caja de lo que debía.
CREATE OR REPLACE VIEW contabilidad.v_declarado_con_saldo AS
SELECT d.id_declaracion, d.numero, d.fecha, COALESCE(d.id_cita, -d.id_declaracion) AS id_cita, a.id_estudiante,
       a.saldo_a_favor + LEAST(a.debe, k.pagado) AS importe
  FROM contabilidad.declaracion_cobro d JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version)
  CROSS JOIN LATERAL (SELECT CASE WHEN a.debe > 0 THEN COALESCE((
                       SELECT GREATEST(SUM(v.importe) - GREATEST(a.saldo_a_favor - MIN(x.saldo_declarado), 0), 0)
                         FROM contabilidad.v_anticipo_de_clase v JOIN contabilidad.cobro_caja_renglon x USING (id_renglon)
                        WHERE x.id_declaracion = d.id_declaracion AND v.id_estudiante = a.id_estudiante), 0) ELSE 0 END AS pagado) k
 WHERE d.estado IN ('POR_CONFIRMAR', 'OBSERVADA') AND (a.saldo_a_favor > 0 OR k.pagado > 0);

CREATE OR REPLACE FUNCTION contabilidad.fn_saldo_a_favor(p_estudiante bigint, p_fecha date, p_cita bigint DEFAULT NULL, p_declaracion bigint DEFAULT NULL)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  WITH propia AS (
    SELECT COALESCE(p_cita, (SELECT COALESCE(d.id_cita, -d.id_declaracion) FROM contabilidad.declaracion_cobro d WHERE d.id_declaracion = p_declaracion)) AS id_cita),
  declarado AS (
    SELECT id_cita, importe FROM contabilidad.v_declarado_con_saldo
     WHERE id_estudiante = p_estudiante AND id_declaracion IS DISTINCT FROM p_declaracion),
  anticipo AS (
    SELECT id_cita, importe, revisado, fecha_contable <= p_fecha AS a_tiempo FROM contabilidad.v_anticipo_de_clase WHERE id_estudiante = p_estudiante)
  -- La propia clase cuenta siempre con su anticipo, aunque esté por revisar o se haya pagado después: lo que
  -- le falte a otra no se lo quita.
  SELECT (COALESCE((SELECT SUM(importe) FROM anticipo WHERE id_cita = (SELECT id_cita FROM propia)), 0) + GREATEST(
    COALESCE((SELECT SUM(p.disponible) FROM contabilidad.fn_partidas_a_favor(p_estudiante) p WHERE p.fecha <= p_fecha), 0)
    -- Lo que apartan los cobros sin revisar.
    - COALESCE((SELECT SUM(c.saldo_a_favor) FROM contabilidad.cobro_caja c
                 WHERE c.id_estudiante = p_estudiante AND c.saldo_a_favor > 0 AND c.estado IN ('POR_REVISAR', 'OBSERVADO')
                   AND c.numero <> contabilidad.fn_documento_en_curso()), 0)
    -- Cada clase o matrícula aparta lo que declaró o su anticipo, lo que sea mayor. Lo que aún no entró no se resta.
    - COALESCE((SELECT SUM(x.aparta) FROM (
        SELECT GREATEST(SUM(u.declarado) - SUM(u.por_entrar), SUM(u.entro), 0) AS aparta
          FROM (SELECT id_cita, importe AS declarado, 0 AS por_entrar, 0 AS entro FROM declarado
                UNION ALL
                SELECT id_cita, 0, CASE WHEN revisado THEN 0 ELSE importe END, CASE WHEN revisado AND a_tiempo THEN importe ELSE 0 END FROM anticipo) u
         WHERE u.id_cita IS DISTINCT FROM (SELECT id_cita FROM propia) GROUP BY u.id_cita) x), 0)
    - COALESCE((SELECT SUM(importe) FROM anticipo WHERE id_cita = (SELECT id_cita FROM propia) AND revisado AND a_tiempo), 0), 0))::numeric(12,2)
$fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_saldo_declarado(p_estudiante bigint)
RETURNS TABLE (id_declaracion bigint, numero text, fecha date, sin_anticipo numeric) LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT d.id_declaracion, d.numero, d.fecha, GREATEST(d.importe - COALESCE((SELECT SUM(v.importe) FROM contabilidad.v_anticipo_de_clase v
           WHERE v.id_cita = d.id_cita AND v.id_estudiante = p_estudiante), 0), 0)
    FROM contabilidad.v_declarado_con_saldo d WHERE d.id_estudiante = p_estudiante
$fn$;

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
   WHERE c.id_estudiante = p_estudiante AND (CASE WHEN p_cita > 0 THEN x.id_cita IN (SELECT id_cita FROM antes)
     ELSE x.tipo = 'ANTICIPO' AND x.id_declaracion = -p_cita END);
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

-- Una matrícula o una cancelación tardía que contabilidad devuelve a la bandeja. Las clases ya lo hacen con su estado.
CREATE OR REPLACE FUNCTION contabilidad.fn_vuelve_la_declaracion()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  PERFORM contabilidad.fn_reenganchar_anticipo(-NEW.id_declaracion, a.id_estudiante, NEW.fecha)
     FROM (SELECT id_estudiante FROM contabilidad.declaracion_alumno WHERE id_declaracion = NEW.id_declaracion AND version = OLD.version
            ORDER BY id_estudiante) a;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_vuelve_la_declaracion BEFORE UPDATE OF estado ON contabilidad.declaracion_cobro FOR EACH ROW
  WHEN (NEW.origen IN ('MATRICULA', 'CANCELACION_TARDIA') AND OLD.estado IN ('CONFIRMADA', 'RETIRADA')
        AND NEW.estado IN ('POR_CONFIRMAR', 'OBSERVADA'))
  EXECUTE FUNCTION contabilidad.fn_vuelve_la_declaracion();

-- Cuánto de lo que alguien quedó debiendo ya está pagado en caja: lo que se cobró de esa deuda, o lo que pagó por
-- adelantado y la declaración no usó. Nunca más de lo que de verdad tiene, y sin contar el cobro que se corrige.
CREATE OR REPLACE FUNCTION contabilidad.fn_pagado_en_caja(p_declaracion bigint, p_estudiante bigint)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT COALESCE((
    SELECT CASE WHEN k.propio = 0 THEN 0 ELSE GREATEST(LEAST(a.debe, GREATEST(k.propio - a.saldo_a_favor, k.de_la_deuda),
             contabilidad.fn_saldo_a_favor_sin(a.id_estudiante, d.fecha, d.id_declaracion) - a.saldo_a_favor), 0) END
      FROM contabilidad.declaracion_cobro d JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version)
      CROSS JOIN LATERAL (SELECT COALESCE(SUM(v.importe), 0) AS propio,
                                 COALESCE(SUM(v.importe) FILTER (WHERE x.id_declaracion = d.id_declaracion), 0)
                                   - GREATEST(a.saldo_a_favor - MIN(x.saldo_declarado) FILTER (WHERE x.id_declaracion = d.id_declaracion), 0) AS de_la_deuda
                            FROM contabilidad.v_anticipo_de_clase v JOIN contabilidad.cobro_caja_renglon x USING (id_renglon)
                           WHERE v.id_estudiante = a.id_estudiante AND v.id_cita = COALESCE(d.id_cita, -d.id_declaracion)
                             AND v.numero <> contabilidad.fn_documento_en_curso()) k
     WHERE d.id_declaracion = p_declaracion AND a.id_estudiante = p_estudiante AND a.debe > 0
       AND d.estado IN ('POR_CONFIRMAR', 'OBSERVADA')), 0)::numeric(12,2)
$fn$;
