-- 044_clase_cobrada_una_sola_vez.sql
-- Propósito:
--   Que la misma clase no se cobre dos veces ni se le pague dos veces al tutor aunque se haya
--   anotado dos veces. La regla de la migración 039 compara el número de clase; el parte creaba
--   una clase nueva en cada envío, así que repetirlo cobraba de nuevo.
--   1. No se registra una clase que se cruza con otra vigente del mismo alumno y tutor.
--   2. No se cobra una clase si el alumno ya pagó otra con ese tutor en ese horario.
--   3. Una clase anulada o dada de baja no se cobra.
--
-- Qué es «la misma clase»:
--   mismo alumno, mismo tutor y horarios que se cruzan. Los intervalos son [llegada, salida):
--   dos materias seguidas que solo se tocan en el borde son clases distintas. Otro alumno a la
--   misma hora (clase de grupo) o el mismo alumno con otro tutor también lo son.
--
-- Qué no cuenta:
--   ventas anuladas o revertidas, y clases anuladas o inactivas. Las clases cruzadas anteriores a
--   esta regla se conservan y se pueden cobrar, anular o corregir. Si el parte coincide con una
--   clase registrada y sin cobrar, la API cobra esa y no crea otra.
--
-- Concurrencia: cada alta, cambio de horario o cobro toma el turno del alumno (la misma clave 3702 del saldo de paquete,
--   para no crear otro orden de espera) y después mira. El segundo envío ve lo que hizo el primero.
--
-- Datos: no modifica filas ni aborta. Los cobros cruzados anteriores se avisan aquí y se listan
--   en docs/db/diagnostico-ventas-tienda-cuentas.sql (consulta 14). Idempotente.

-- Con la API en marcha se espera el turno sin trabar a nadie. La función nace en la 050: en una
-- base nueva, donde esta migración corre antes, todavía no hay a quién esperar.
DO $do$
BEGIN
  IF to_regprocedure('infraestructura.fn_bloquear_para_migrar(text[], text)') IS NOT NULL THEN
    PERFORM infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.clase_por_hora', 'contabilidad.transaccion_venta'], 'SHARE ROW EXCLUSIVE');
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

  -- Se mira con la clase ya bloqueada: una anulación simultánea se ve aquí.
  IF v_clase.estado_operativo = 'ANULADA' OR lower(COALESCE(v_clase.estado_registro, 'activo')) <> 'activo' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_clase_vigente',
      MESSAGE = format('La clase %s está anulada o dada de baja y no se puede cobrar.', NEW.id_clase_por_hora);
  END IF;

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

-- La 039 solo mira al crear la venta. El nombre la ordena después de la regla de documento
-- contabilizado, que es la que debe responder si la venta ya está en los libros.
CREATE OR REPLACE TRIGGER trg_vigente_clase_sin_cobrar BEFORE UPDATE ON contabilidad.transaccion_venta
  FOR EACH ROW WHEN (
    NEW.id_clase_por_hora IS NOT NULL AND NEW.estado_documento = 'CONTABILIZADO'
    AND lower(COALESCE(NEW.estado_registro, 'activo')) = 'activo'
    AND ((NEW.id_clase_por_hora, NEW.id_cliente) IS DISTINCT FROM (OLD.id_clase_por_hora, OLD.id_cliente)
         OR OLD.estado_documento <> 'CONTABILIZADO' OR lower(COALESCE(OLD.estado_registro, 'activo')) <> 'activo'))
  EXECUTE FUNCTION contabilidad.fn_exigir_clase_sin_cobrar();

-- Dos clases vigentes del mismo alumno y tutor a la misma hora son una anotada dos veces: el
-- tutor la cobraría dos veces.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_impedir_clase_repetida()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog' AS $fn$
DECLARE
  v_otra record;
  v_horario text;
  v_venta bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(3702, NEW.id_estudiante);
  SELECT c.id_clase, c.hora_llegada, c.hora_salida,
         c.hora_llegada = NEW.hora_llegada AND c.hora_salida IS NOT DISTINCT FROM NEW.hora_salida AS coincide
    INTO v_otra
    FROM servicios_educativos.clase_por_hora c
   WHERE c.id_estudiante = NEW.id_estudiante AND c.id_tutor = NEW.id_tutor AND c.id_clase <> NEW.id_clase
     AND c.hora_llegada < COALESCE(NEW.hora_salida, NEW.hora_llegada + interval '1 minute')
     AND COALESCE(c.hora_salida, c.hora_llegada + interval '1 minute') > NEW.hora_llegada
     AND c.estado_operativo <> 'ANULADA' AND lower(COALESCE(c.estado_registro, 'activo')) = 'activo'
   ORDER BY coincide DESC, c.id_clase LIMIT 1;
  IF v_otra.id_clase IS NULL THEN RETURN NEW; END IF;

  v_horario := to_char(v_otra.hora_llegada, 'DD/MM/YYYY "de" HH24:MI')
    || COALESCE(' a ' || to_char(v_otra.hora_salida, 'HH24:MI'), ' (sin cerrar)');
  SELECT f.id_transaccion INTO v_venta FROM contabilidad.fn_venta_de_la_misma_clase(
    NEW.id_clase, NEW.id_estudiante, NEW.id_tutor, NEW.hora_llegada, NEW.hora_salida) f;
  IF v_venta IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_clase_cobrada_horario',
      MESSAGE = format('Esta clase ya fue cobrada en la venta %s: el alumno tiene con el mismo tutor la clase %s, del %s. '
        || 'Si hay un error, anula esa venta antes de registrar otra.', v_venta, v_otra.id_clase, v_horario);
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_clase_repetida',
    MESSAGE = format('El alumno ya tiene registrada con el mismo tutor la clase %s, del %s. ', v_otra.id_clase, v_horario)
      || CASE WHEN v_otra.coincide AND TG_OP = 'INSERT' THEN 'No hace falta registrarla otra vez.'
              WHEN v_otra.coincide THEN 'Si es la misma, anula una de las dos.'
              ELSE 'Si es la misma, corrige el horario para que coincida; si es otra, elige una hora que no se cruce.' END;
END $fn$;

CREATE OR REPLACE TRIGGER trg_impedir_clase_repetida_al_crear BEFORE INSERT ON servicios_educativos.clase_por_hora
  FOR EACH ROW WHEN (NEW.estado_operativo <> 'ANULADA' AND lower(COALESCE(NEW.estado_registro, 'activo')) = 'activo')
  EXECUTE FUNCTION servicios_educativos.fn_impedir_clase_repetida();
CREATE OR REPLACE TRIGGER trg_impedir_clase_repetida_al_cambiar BEFORE UPDATE ON servicios_educativos.clase_por_hora
  FOR EACH ROW WHEN (
    NEW.estado_operativo <> 'ANULADA' AND lower(COALESCE(NEW.estado_registro, 'activo')) = 'activo'
    AND ((NEW.hora_llegada, NEW.hora_salida, NEW.id_tutor, NEW.id_estudiante)
           IS DISTINCT FROM (OLD.hora_llegada, OLD.hora_salida, OLD.id_tutor, OLD.id_estudiante)
         OR OLD.estado_operativo = 'ANULADA' OR lower(COALESCE(OLD.estado_registro, 'activo')) <> 'activo'))
  EXECUTE FUNCTION servicios_educativos.fn_impedir_clase_repetida();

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

  SELECT count(*) INTO v_total
    FROM servicios_educativos.clase_por_hora c
   WHERE c.estado_operativo <> 'ANULADA' AND lower(COALESCE(c.estado_registro, 'activo')) = 'activo'
     AND EXISTS (SELECT 1 FROM servicios_educativos.clase_por_hora o
                  WHERE o.id_tutor = c.id_tutor AND o.id_estudiante = c.id_estudiante AND o.id_clase < c.id_clase
                    AND o.hora_llegada < COALESCE(c.hora_salida, c.hora_llegada + interval '1 minute')
                    AND COALESCE(o.hora_salida, o.hora_llegada + interval '1 minute') > c.hora_llegada
                    AND o.estado_operativo <> 'ANULADA' AND lower(COALESCE(o.estado_registro, 'activo')) = 'activo');
  IF v_total > 0 THEN
    RAISE WARNING 'Hay % clase(s) que se cruzan con otra anterior del mismo alumno y tutor. No se modificó ninguna: '
      'revisa la consulta 16 del diagnóstico antes de pagar al tutor y anula las que sobren.', v_total;
  END IF;
END $do$;
