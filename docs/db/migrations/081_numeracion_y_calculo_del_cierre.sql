-- 081_numeracion_y_calculo_del_cierre.sql
-- Propósito:
--   1. Número correlativo de cada asiento por gestión (AS-2026-0001). Es la misma numeración de la
--      migración 070 y las mismas tablas: la que llegue primero las crea y la otra las aprovecha.
--      Los números ya emitidos no cambian.
--   2. Vista del libro con número y clase de asiento, para los reportes.
--   3. Cálculo de los asientos de cierre. La vista previa y el cierre usan la misma función.
--   4. `fn_ajustar_a_gestion`: coloca sobre los disparadores de las migraciones 070 y 071 la
--      excepción de los asientos de cierre. La ejecuta también `migrate-prod.js` al terminar, por
--      si esas migraciones llegan después de esta.
--
-- Datos: asigna número a los asientos que no lo tienen. No modifica ningún asiento. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(
  ARRAY['contabilidad.transaccion', 'contabilidad.transaccion_movimiento_cuenta'], 'SHARE ROW EXCLUSIVE');

-- ── Correlativos (igual que en la 060) ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS infraestructura.correlativo_documento (
  serie   varchar(10) NOT NULL CHECK (serie ~ '^[A-Z]{2,10}$'),
  gestion integer NOT NULL CHECK (gestion BETWEEN 2000 AND 2200),
  ultimo  integer NOT NULL CHECK (ultimo > 0),
  PRIMARY KEY (serie, gestion)
);
COMMENT ON TABLE infraestructura.correlativo_documento IS
  'Último número usado por serie y gestión. Se avanza en la transacción del documento: si falla, el número no se pierde.';

CREATE OR REPLACE FUNCTION infraestructura.fn_siguiente_numero(p_serie text, p_fecha date)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_gestion integer := EXTRACT(YEAR FROM p_fecha);
  v_numero integer;
BEGIN
  INSERT INTO infraestructura.correlativo_documento AS c (serie, gestion, ultimo) VALUES (p_serie, v_gestion, 1)
  ON CONFLICT (serie, gestion) DO UPDATE SET ultimo = c.ultimo + 1
  RETURNING ultimo INTO v_numero;
  RETURN format('%s-%s-%s', p_serie, v_gestion, lpad(v_numero::text, GREATEST(4, length(v_numero::text)), '0'));
END $fn$;

CREATE TABLE IF NOT EXISTS contabilidad.asiento_numero (
  id_transaccion bigint PRIMARY KEY REFERENCES contabilidad.transaccion (id_transaccion) ON DELETE CASCADE,
  numero         varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^AS-[0-9]{4}-[0-9]{4,}$')
);
COMMENT ON TABLE contabilidad.asiento_numero IS
  'Número correlativo de cada asiento. Aparte porque la cabecera no se edita y el número se asigna al final.';

-- De una vez y no asiento por asiento: pedir miles de números en una sola transacción es cada vez más lento.
WITH nuevos AS (
  SELECT t.id_transaccion, EXTRACT(year FROM t.fecha_transaccion)::integer AS anio,
         row_number() OVER (PARTITION BY EXTRACT(year FROM t.fecha_transaccion) ORDER BY t.id_transaccion) AS n
    FROM contabilidad.transaccion t
   WHERE NOT EXISTS (SELECT 1 FROM contabilidad.asiento_numero x WHERE x.id_transaccion = t.id_transaccion)),
contados AS (
  INSERT INTO infraestructura.correlativo_documento AS c (serie, gestion, ultimo)
  SELECT 'AS', anio, MAX(n) FROM nuevos GROUP BY anio
  ON CONFLICT (serie, gestion) DO UPDATE SET ultimo = c.ultimo + EXCLUDED.ultimo
  RETURNING gestion, ultimo)
INSERT INTO contabilidad.asiento_numero (id_transaccion, numero)
SELECT id_transaccion, format('AS-%s-%s', anio, lpad(k::text, GREATEST(4, length(k::text)), '0'))
  FROM (SELECT n.id_transaccion, n.anio, c.ultimo - MAX(n.n) OVER (PARTITION BY n.anio) + n.n AS k
          FROM nuevos n JOIN contados c ON c.gestion = n.anio) x
 ORDER BY id_transaccion;

-- La gestión puede no coincidir con el año calendario: manda el año en que termina.
CREATE OR REPLACE FUNCTION contabilidad.fn_fecha_de_serie(p_fecha date)
RETURNS date LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT COALESCE((SELECT make_date(anio, 1, 1) FROM contabilidad.gestion_contable WHERE p_fecha BETWEEN fecha_inicio AND fecha_fin), p_fecha)
$fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_ajustar_a_gestion()
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $ajuste$
DECLARE
  v_cuentas bigint[];
BEGIN
  PERFORM infraestructura.fn_bloquear_para_migrar(
    ARRAY['contabilidad.transaccion', 'contabilidad.transaccion_movimiento_cuenta'], 'SHARE ROW EXCLUSIVE');

  -- Diferido: el correlativo bloquea a los demás asientos de la gestión solo un instante al terminar.
  CREATE OR REPLACE FUNCTION contabilidad.fn_numerar_asiento()
  RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  BEGIN
    INSERT INTO contabilidad.asiento_numero (id_transaccion, numero)
    SELECT t.id_transaccion, infraestructura.fn_siguiente_numero('AS', contabilidad.fn_fecha_de_serie(t.fecha_transaccion))
      FROM contabilidad.transaccion t WHERE t.id_transaccion = NEW.id_transaccion;
    RETURN NULL;
  END $fn$;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_numerar_asiento' AND tgrelid = 'contabilidad.transaccion'::regclass) THEN
    CREATE CONSTRAINT TRIGGER trg_numerar_asiento AFTER INSERT ON contabilidad.transaccion
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_numerar_asiento();
  END IF;

  -- El cierre de balance y su apertura se anulan entre sí. Si pasaran por las partidas abiertas, cada
  -- deuda se cancelaría y renacería con otra fecha y otro documento: se perdería su antigüedad.
  IF to_regprocedure('contabilidad.fn_movimiento_a_partida()') IS NOT NULL THEN
    CREATE OR REPLACE TRIGGER trg_movimiento_a_partida AFTER INSERT ON contabilidad.transaccion_movimiento_cuenta
      FOR EACH ROW WHEN (contabilidad.fn_motor_gestion() IS DISTINCT FROM 'PAQUETE')
      EXECUTE FUNCTION contabilidad.fn_movimiento_a_partida();
  END IF;
  -- Lo mismo al recorrer la historia de una cuenta: sus asientos de cierre no son movimientos del titular.
  IF to_regprocedure('contabilidad.fn_partidas_reconstruir(bigint)') IS NOT NULL THEN
    CREATE OR REPLACE FUNCTION contabilidad.fn_partidas_reconstruir(p_cuenta bigint)
    RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
    DECLARE
      m contabilidad.transaccion_movimiento_cuenta;
    BEGIN
      IF EXISTS (SELECT 1 FROM contabilidad.partida_abierta WHERE id_cuenta = p_cuenta) THEN RETURN; END IF;
      FOR m IN SELECT x.* FROM contabilidad.transaccion_movimiento_cuenta x JOIN contabilidad.transaccion t USING (id_transaccion)
                WHERE x.id_cuenta = p_cuenta AND lower(COALESCE(x.estado_registro, 'activo')) = 'activo'
                  AND lower(COALESCE(t.estado_registro, 'activo')) = 'activo'
                  AND NOT EXISTS (SELECT 1 FROM contabilidad.asiento_de_gestion g
                                   WHERE g.id_transaccion = t.id_transaccion AND g.id_cierre IS NOT NULL)
                ORDER BY t.fecha_transaccion, t.id_transaccion, x.id_movimiento LOOP
        PERFORM contabilidad.fn_partida_registrar(m, false);
      END LOOP;
    END $fn$;
    -- Si las partidas se instalaron con un año ya cerrado, nacieron con la fecha de la apertura: se rehacen.
    SELECT array_agg(DISTINCT p.id_cuenta ORDER BY p.id_cuenta) INTO v_cuentas FROM contabilidad.partida_abierta p
     WHERE EXISTS (SELECT 1 FROM contabilidad.asiento_de_gestion g
                    WHERE g.id_cierre IS NOT NULL AND (g.id_transaccion = p.id_transaccion OR g.id_transaccion IN (
                          SELECT a.id_transaccion FROM contabilidad.partida_aplicacion a WHERE a.id_partida = p.id_partida)));
    IF v_cuentas IS NOT NULL THEN
      ALTER TABLE contabilidad.partida_abierta DISABLE TRIGGER trg_solo_desde_el_mayor;
      ALTER TABLE contabilidad.partida_aplicacion DISABLE TRIGGER trg_solo_desde_el_mayor;
      DELETE FROM contabilidad.partida_abierta WHERE id_cuenta = ANY (v_cuentas);
      PERFORM contabilidad.fn_partidas_reconstruir(c) FROM unnest(v_cuentas) AS c;
      ALTER TABLE contabilidad.partida_abierta ENABLE TRIGGER trg_solo_desde_el_mayor;
      ALTER TABLE contabilidad.partida_aplicacion ENABLE TRIGGER trg_solo_desde_el_mayor;
    END IF;
  END IF;
  IF to_regprocedure('contabilidad.fn_movimiento_de_paquete()') IS NOT NULL THEN
    CREATE OR REPLACE TRIGGER trg_movimiento_de_paquete AFTER INSERT ON contabilidad.transaccion_movimiento_cuenta
      FOR EACH ROW WHEN (contabilidad.fn_motor_gestion() IS DISTINCT FROM 'PAQUETE')
      EXECUTE FUNCTION contabilidad.fn_movimiento_de_paquete();
  END IF;
END $ajuste$;
REVOKE ALL ON FUNCTION contabilidad.fn_ajustar_a_gestion() FROM PUBLIC;
SELECT contabilidad.fn_ajustar_a_gestion();

-- ¿Está todo eso puesto? Lo preguntan `migrate-prod.js` y el cierre antes de escribir.
CREATE OR REPLACE FUNCTION contabilidad.fn_gestion_ajustada()
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'contabilidad.transaccion_movimiento_cuenta'::regclass
                        AND tgname IN ('trg_movimiento_a_partida', 'trg_movimiento_de_paquete') AND tgqual IS NULL)
     AND EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('contabilidad.fn_numerar_asiento()') AND prosrc LIKE '%fn_fecha_de_serie%')
     AND NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('contabilidad.fn_partidas_reconstruir(bigint)')
                        AND prosrc NOT LIKE '%asiento_de_gestion%')
$fn$;

-- ── Libro con número y clase ─────────────────────────────────────────────────────────────

CREATE OR REPLACE VIEW contabilidad.v_movimiento_libro AS
SELECT m.*, n.numero, a.clase, a.id_cierre
  FROM contabilidad.v_movimiento_contable m
  LEFT JOIN contabilidad.asiento_numero n ON n.id_transaccion = m.id_transaccion
  LEFT JOIN contabilidad.asiento_de_gestion a ON a.id_transaccion = m.id_transaccion;
COMMENT ON VIEW contabilidad.v_movimiento_libro IS
  'v_movimiento_contable con el número del asiento y, si es de apertura, ajuste o cierre, su clase.';

-- ── Cálculo del cierre ───────────────────────────────────────────────────────────────────

-- Saldo de cada cuenta a una fecha, como si el cierre de esa gestión no existiera.
CREATE OR REPLACE FUNCTION contabilidad.fn_saldos_de_gestion(p_inicio date, p_fecha date)
RETURNS TABLE (id_cuenta bigint, tipo text, sub_tipo text, saldo numeric)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT m.id_cuenta, m.tipo_reporte::text, m.sub_tipo::text, SUM(m.debe - m.haber)
    FROM contabilidad.v_movimiento_libro m
   WHERE m.fecha_transaccion <= p_fecha
     AND (m.clase IS NULL OR m.clase NOT IN ('CIERRE_BALANCE', 'APERTURA', 'CIERRE_RESULTADOS')
          OR (m.clase = 'CIERRE_RESULTADOS' AND m.fecha_transaccion < p_inicio))
   GROUP BY 1, 2, 3 HAVING SUM(m.debe - m.haber) <> 0
$fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_lineas_de_cierre(p_gestion bigint, p_resultado bigint, p_acumulado bigint)
RETURNS TABLE (orden integer, clase text, fecha date, id_cuenta bigint, debe numeric, haber numeric)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  WITH g AS (SELECT fecha_inicio, fecha_fin FROM contabilidad.gestion_contable WHERE id_gestion = p_gestion),
  s AS MATERIALIZED (SELECT f.* FROM g, contabilidad.fn_saldos_de_gestion(g.fecha_inicio, g.fecha_fin) f),
  neto AS (SELECT COALESCE(SUM(saldo), 0) AS valor FROM s WHERE tipo = 'RESULTADOS'),
  final AS (
    SELECT id_cuenta, SUM(saldo) AS saldo
      FROM (SELECT id_cuenta, saldo FROM s WHERE tipo = 'BALANCE' UNION ALL SELECT p_resultado, valor FROM neto) x
     GROUP BY id_cuenta HAVING SUM(saldo) <> 0),
  lineas AS (
    SELECT 1 AS orden, 'CIERRE_RESULTADOS' AS clase, 0 AS dias, id_cuenta, -saldo AS importe FROM s WHERE tipo = 'RESULTADOS'
    UNION ALL SELECT 1, 'CIERRE_RESULTADOS', 0, p_resultado, valor FROM neto WHERE valor <> 0
    UNION ALL SELECT 2, 'CIERRE_BALANCE', 0, id_cuenta, -saldo FROM final
    UNION ALL SELECT 3, 'APERTURA', 1, id_cuenta, saldo FROM final
    UNION ALL SELECT 4, 'TRASLADO', 1, c.id, c.signo * f.saldo FROM final f
              CROSS JOIN (VALUES (p_resultado, -1), (p_acumulado, 1)) AS c(id, signo) WHERE f.id_cuenta = p_resultado)
  SELECT l.orden, l.clase, g.fecha_fin + l.dias, l.id_cuenta, GREATEST(l.importe, 0), GREATEST(-l.importe, 0) FROM lineas l, g
$fn$;

-- Cambia con cualquier asiento que entre en la gestión o antes, aunque no mueva los saldos.
CREATE OR REPLACE FUNCTION contabilidad.fn_huella_de_cierre(p_gestion bigint, p_resultado bigint, p_acumulado bigint)
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT encode(sha256(convert_to(concat_ws('|', p_gestion, p_resultado, p_acumulado,
    (SELECT string_agg(concat_ws(':', l.orden, l.id_cuenta, l.debe, l.haber), ',' ORDER BY l.orden, l.id_cuenta, l.debe)
       FROM contabilidad.fn_lineas_de_cierre(p_gestion, p_resultado, p_acumulado) l),
    (SELECT concat_ws(':', COUNT(*), MAX(t.id_transaccion)) FROM contabilidad.transaccion t
      WHERE t.fecha_transaccion <= (SELECT fecha_fin FROM contabilidad.gestion_contable WHERE id_gestion = p_gestion))), 'UTF8')), 'hex')
$fn$;

SELECT seguridad.fn_auditar_tabla('contabilidad.asiento_numero');
