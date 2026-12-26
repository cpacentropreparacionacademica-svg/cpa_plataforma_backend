-- 044_clase_cobrada_una_sola_vez.sql
-- Propósito:
--   Que la misma clase no se cobre dos veces aunque se haya anotado dos veces. La regla de la
--   migración 039 compara el número de clase; el parte crea una clase nueva en cada envío, así
--   que repetirlo cobraba de nuevo.
--
-- Qué es «la misma clase»:
--   mismo alumno, mismo tutor y horarios que se cruzan. Los intervalos son [llegada, salida):
--   dos materias seguidas que solo se tocan en el borde son clases distintas. Otro alumno a la
--   misma hora (clase de grupo) o el mismo alumno con otro tutor también lo son.
--
-- Qué no cuenta:
--   ventas anuladas o revertidas, y clases anuladas o inactivas. Una clase registrada antes y
--   todavía sin cobrar no impide nada: lo que se compara son cobros vigentes.
--
-- Concurrencia: cada cobro toma el turno del alumno (la misma clave 3702 del saldo de paquete,
--   para no crear otro orden de espera) y después mira. El segundo envío ve lo que hizo el primero.
--
-- Datos: no modifica filas ni aborta. Los cobros cruzados anteriores se avisan aquí y se listan
--   en docs/db/diagnostico-ventas-tienda-cuentas.sql (consulta 14). Idempotente.

-- Con la API en marcha se espera el turno sin trabar a nadie. La función nace en la 050: en una
-- base nueva, donde esta migración corre antes, todavía no hay a quién esperar.
DO $do$
BEGIN
  IF to_regprocedure('infraestructura.fn_bloquear_para_migrar(text[], text)') IS NOT NULL THEN
    PERFORM infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.clase_por_hora'], 'SHARE ROW EXCLUSIVE');
  END IF;
END $do$;

-- Venta vigente del alumno por OTRA clase con el mismo tutor y horario cruzado. Una clase sin
-- hora de salida sigue abierta: hasta que se cierre solo ocupa el momento en que empezó.
CREATE OR REPLACE FUNCTION contabilidad.fn_venta_de_la_misma_clase(
  p_clase bigint, p_alumno bigint, p_tutor bigint, p_llegada timestamp, p_salida timestamp)
RETURNS TABLE (id_transaccion bigint, llegada timestamp, salida timestamp)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog' AS $fn$
  SELECT v.id_transaccion, c.hora_llegada, c.hora_salida
    FROM servicios_educativos.clase_por_hora c
    JOIN contabilidad.transaccion_venta v ON v.id_clase_por_hora = c.id_clase
   WHERE c.id_tutor = p_tutor
     AND c.id_clase <> p_clase
     AND c.hora_llegada < COALESCE(p_salida, p_llegada + interval '1 minute')
     AND COALESCE(c.hora_salida, c.hora_llegada + interval '1 minute') > p_llegada
     AND c.estado_operativo <> 'ANULADA'
     AND lower(COALESCE(c.estado_registro, 'activo')) = 'activo'
     AND COALESCE(v.id_cliente, c.id_estudiante) = p_alumno
     AND v.estado_documento = 'CONTABILIZADO'
     AND lower(COALESCE(v.estado_registro, 'activo')) = 'activo'
     AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = v.id_transaccion)
   ORDER BY v.id_transaccion LIMIT 1
$fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_clase_sin_cobrar()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'contabilidad', 'servicios_educativos' AS $fn$
DECLARE
  v_clase servicios_educativos.clase_por_hora;
  v_alumno bigint;
  v_previa bigint;
  v_otra record;
BEGIN
  SELECT * INTO v_clase FROM servicios_educativos.clase_por_hora c
   WHERE c.id_clase = NEW.id_clase_por_hora FOR NO KEY UPDATE;
  v_alumno := COALESCE(NEW.id_cliente, v_clase.id_estudiante);

  SELECT v.id_transaccion INTO v_previa
    FROM contabilidad.transaccion_venta v
   WHERE v.id_clase_por_hora = NEW.id_clase_por_hora
     AND v.id_transaccion <> NEW.id_transaccion
     AND COALESCE(v.id_cliente, v_clase.id_estudiante) = v_alumno
     AND v.estado_documento = 'CONTABILIZADO'
     AND lower(COALESCE(v.estado_registro, 'activo')) = 'activo'
     AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = v.id_transaccion)
   LIMIT 1;

  IF v_previa IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505', CONSTRAINT = 'ux_venta_vigente_por_clase', COLUMN = 'id_clase_por_hora',
      MESSAGE = format('La clase %s ya fue cobrada a este alumno en la venta %s. '
        || 'Si hay un error, anula esa venta antes de registrar otra.', NEW.id_clase_por_hora, v_previa);
  END IF;

  PERFORM pg_advisory_xact_lock(3702, v_alumno::int);
  SELECT * INTO v_otra FROM contabilidad.fn_venta_de_la_misma_clase(
    v_clase.id_clase, v_alumno, v_clase.id_tutor, v_clase.hora_llegada, v_clase.hora_salida);
  IF v_otra.id_transaccion IS NOT NULL THEN
    RAISE EXCEPTION USING
      ERRCODE = '23505', CONSTRAINT = 'ux_venta_vigente_por_horario', COLUMN = 'hora_ingreso',
      MESSAGE = format('Esta clase ya fue cobrada: el alumno tiene pagada con el mismo tutor la del %s, en la venta %s. '
        || 'Si hay un error, anula esa venta antes de registrar otra.',
        to_char(v_otra.llegada, 'DD/MM/YYYY "de" HH24:MI') || COALESCE(' a ' || to_char(v_otra.salida, 'HH24:MI'), ''),
        v_otra.id_transaccion);
  END IF;
  RETURN NEW;
END $fn$;

-- Mover una clase cobrada encima de otra también cobrada dejaría dos cobros por la misma.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_impedir_cruce_de_clases_cobradas()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog' AS $fn$
DECLARE
  v_alumno bigint;
  v_otra record;
BEGIN
  FOR v_alumno IN
    SELECT DISTINCT COALESCE(v.id_cliente, NEW.id_estudiante)
      FROM contabilidad.transaccion_venta v
     WHERE v.id_clase_por_hora = NEW.id_clase AND v.estado_documento = 'CONTABILIZADO'
       AND lower(COALESCE(v.estado_registro, 'activo')) = 'activo'
       AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = v.id_transaccion)
     ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(3702, v_alumno::int);
    SELECT * INTO v_otra FROM contabilidad.fn_venta_de_la_misma_clase(
      NEW.id_clase, v_alumno, NEW.id_tutor, NEW.hora_llegada, NEW.hora_salida);
    IF v_otra.id_transaccion IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_clase_cobrada_horario',
        MESSAGE = format('Con ese cambio la clase se cruza con otra del mismo alumno y tutor ya cobrada en la venta %s. '
          || 'Si son la misma, anula una de las dos ventas.', v_otra.id_transaccion);
    END IF;
  END LOOP;
  RETURN NEW;
END $fn$;

CREATE OR REPLACE TRIGGER trg_impedir_cruce_de_clases_cobradas BEFORE UPDATE ON servicios_educativos.clase_por_hora
  FOR EACH ROW WHEN (
    NEW.estado_operativo <> 'ANULADA' AND lower(COALESCE(NEW.estado_registro, 'activo')) = 'activo'
    AND ((NEW.hora_llegada, NEW.hora_salida, NEW.id_tutor, NEW.id_estudiante)
           IS DISTINCT FROM (OLD.hora_llegada, OLD.hora_salida, OLD.id_tutor, OLD.id_estudiante)
         OR OLD.estado_operativo = 'ANULADA' OR lower(COALESCE(OLD.estado_registro, 'activo')) <> 'activo'))
  EXECUTE FUNCTION servicios_educativos.fn_impedir_cruce_de_clases_cobradas();

DO $do$
DECLARE
  v_total bigint;
  v_ejemplos text;
BEGIN
  SELECT count(*), string_agg(format('%s con %s', d.venta, d.previa), ', ') FILTER (WHERE d.orden <= 20)
    INTO v_total, v_ejemplos
    FROM (SELECT v.id_transaccion AS venta, p.id_transaccion AS previa, row_number() OVER (ORDER BY v.id_transaccion) AS orden
            FROM contabilidad.transaccion_venta v
            JOIN servicios_educativos.clase_por_hora c ON c.id_clase = v.id_clase_por_hora
           CROSS JOIN LATERAL contabilidad.fn_venta_de_la_misma_clase(
                   c.id_clase, COALESCE(v.id_cliente, c.id_estudiante), c.id_tutor, c.hora_llegada, c.hora_salida) p
           WHERE p.id_transaccion < v.id_transaccion
             AND c.estado_operativo <> 'ANULADA' AND lower(COALESCE(c.estado_registro, 'activo')) = 'activo'
             AND v.estado_documento = 'CONTABILIZADO' AND lower(COALESCE(v.estado_registro, 'activo')) = 'activo'
             AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = v.id_transaccion)) d;
  IF v_total > 0 THEN
    RAISE WARNING 'Hay % venta(s) de clase que se cruzan con otra anterior del mismo alumno y tutor. No se modificó ninguna: '
      'revisa si son cobros repetidos (consulta 14 del diagnóstico) y anula los que sobren. Ventas: %.', v_total, v_ejemplos;
  END IF;
END $do$;
