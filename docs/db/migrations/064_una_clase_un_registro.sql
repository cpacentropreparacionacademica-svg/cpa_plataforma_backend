-- 064_una_clase_un_registro.sql
-- Propósito:
--   Que la misma clase no se anote ni se cobre por dos caminos: el calendario, el parte del
--   contador y la ruta antigua de clases por hora.
--
-- Reglas, vengan de donde vengan:
--   * Una clase por hora sin cita no se pone a una hora en que el tutor, el aula o el alumno están
--     en el calendario. Si es la misma clase, se inicia o se registra desde ahí.
--   * Las horas reales de un tutor no se cruzan si una de las dos clases es de una cita: cobraría
--     dos veces los mismos minutos. Entre clases sin cita no se comprueba: así se anotan los grupos.
--   * Una clase con venta vigente no cambia de horario, tutor ni alumno: primero se anula la venta.
--     Si se moviera, el parte original ya no la reconocería y la cobraría de nuevo.
--   * Una cita se dicta en un aula, con el mismo criterio que las demás clases (046).
--   * La clase de una cita no se vende con el parte: su cobro nace al cerrarla.
--
-- La agenda y la declaración de cobro escriben con `cpa.agenda_motor = 'si'` en su transacción.
--
-- Datos: no modifica filas; lo anterior se conserva y se puede cerrar o anular. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.cita', 'servicios_educativos.clase_por_hora',
  'contabilidad.transaccion_venta'],
  'SHARE ROW EXCLUSIVE');

CREATE OR REPLACE FUNCTION servicios_educativos.fn_clase_sin_duplicar()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_motor boolean := COALESCE(current_setting('cpa.agenda_motor', true), '') = 'si';
  v_vale constant boolean := NEW.estado_operativo <> 'ANULADA' AND LOWER(COALESCE(NEW.estado_registro, 'activo')) = 'activo';
  v_real constant tsrange := tsrange(NEW.hora_llegada, GREATEST(NEW.hora_salida, NEW.hora_llegada + interval '1 minute'));
  v_se_mueve boolean := true;
  v_otra record;
BEGIN
  IF NOT v_vale THEN RETURN NEW; END IF;
  -- La de una cita la rechaza `trg_proteger_clase_con_cita`: aquí no se revisa.
  IF TG_OP = 'UPDATE' AND NOT v_motor AND EXISTS (SELECT 1 FROM servicios_educativos.cita WHERE id_clase = OLD.id_clase) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    v_se_mueve := (NEW.hora_llegada, NEW.id_tutor, NEW.id_aula, NEW.id_estudiante, NEW.modalidad)
        IS DISTINCT FROM (OLD.hora_llegada, OLD.id_tutor, OLD.id_aula, OLD.id_estudiante, OLD.modalidad)
      OR OLD.estado_operativo = 'ANULADA' OR LOWER(COALESCE(OLD.estado_registro, 'activo')) <> 'activo'
      -- Alargar una clase cerrada; cerrar la que estaba abierta es contar lo que pasó.
      OR (OLD.estado_operativo = 'CERRADA' AND NEW.hora_salida > OLD.hora_salida);
    IF NOT v_se_mueve AND NEW.hora_salida IS NOT DISTINCT FROM OLD.hora_salida THEN RETURN NEW; END IF;
  END IF;

  IF v_se_mueve AND NOT v_motor THEN
    SELECT o.tipo, o.periodo, o.origen, o.id_origen INTO v_otra FROM servicios_educativos.agenda_ocupacion o
     WHERE o.periodo && v_real
       AND ((o.tipo = 'TUTOR' AND o.id_recurso = NEW.id_tutor) OR (o.tipo = 'ALUMNO' AND o.id_recurso = NEW.id_estudiante)
            OR (o.tipo = 'AULA' AND o.id_recurso = NEW.id_aula AND NEW.modalidad IS DISTINCT FROM 'VIRTUAL'))
     ORDER BY o.tipo DESC LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_clase_en_agenda',
        MESSAGE = format('%s ya tiene una clase en el calendario de %s a %s. Si es la misma, regístrala desde ahí.',
          CASE v_otra.tipo WHEN 'TUTOR' THEN 'El tutor' WHEN 'AULA' THEN 'El aula' ELSE 'El alumno' END,
          to_char(lower(v_otra.periodo), 'HH24:MI'), to_char(upper(v_otra.periodo), 'HH24:MI')),
        -- La API lo entrega solo a quien puede ver esa cita.
        DETAIL = CASE WHEN v_otra.origen = 'CITA' THEN format('id_cita=%s', v_otra.id_origen) ELSE '' END;
    END IF;
  END IF;

  -- Desde el día anterior: la otra pudo pasar la medianoche.
  SELECT c.hora_llegada, c.hora_salida INTO v_otra FROM servicios_educativos.clase_por_hora c
   WHERE c.id_tutor = NEW.id_tutor AND c.id_clase <> NEW.id_clase
     AND c.hora_llegada >= NEW.hora_llegada::date - 1 AND c.hora_llegada < upper(v_real)
     AND tsrange(c.hora_llegada, GREATEST(c.hora_salida, c.hora_llegada + interval '1 minute')) && v_real
     AND c.estado_operativo <> 'ANULADA' AND LOWER(COALESCE(c.estado_registro, 'activo')) = 'activo'
     AND (v_motor OR EXISTS (SELECT 1 FROM servicios_educativos.cita ci WHERE ci.id_clase = c.id_clase))
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_clase_minutos_repetidos',
      MESSAGE = format('El tutor ya tiene registrada otra clase desde las %s%s. Revisa las horas reales: no se pagan dos veces.',
        to_char(v_otra.hora_llegada, 'HH24:MI'), COALESCE(' hasta las ' || to_char(v_otra.hora_salida, 'HH24:MI'), ''));
  END IF;
  RETURN NEW;
END $fn$;
-- El turno va antes que la fila y que el del alumno (042 y 044), en el mismo orden que el parte y la agenda.
CREATE OR REPLACE TRIGGER trg_agenda_turno BEFORE INSERT OR UPDATE OR DELETE ON servicios_educativos.clase_por_hora
  FOR EACH STATEMENT EXECUTE FUNCTION servicios_educativos.fn_agenda_turno_primero();
CREATE OR REPLACE TRIGGER trg_agenda_una_sola_clase BEFORE INSERT OR UPDATE ON servicios_educativos.clase_por_hora
  FOR EACH ROW EXECUTE FUNCTION servicios_educativos.fn_clase_sin_duplicar();

CREATE OR REPLACE FUNCTION servicios_educativos.fn_clase_cobrada_no_se_mueve()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_venta bigint;
BEGIN
  SELECT v.id_transaccion INTO v_venta FROM contabilidad.transaccion_venta v
   WHERE v.id_clase_por_hora = OLD.id_clase AND v.estado_documento = 'CONTABILIZADO'
     AND lower(COALESCE(v.estado_registro, 'activo')) = 'activo'
     AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = v.id_transaccion)
   ORDER BY 1 LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_clase_cobrada_cambio',
      MESSAGE = format('La clase %s ya está cobrada en la venta %s. Para cambiar su horario, su tutor o su alumno, '
        || 'anula primero esa venta.', OLD.id_clase, v_venta);
  END IF;
  RETURN NEW;
END $fn$;
-- Poner la salida a una que seguía abierta es cerrarla, no moverla.
CREATE OR REPLACE TRIGGER trg_clase_cobrada_no_se_mueve BEFORE UPDATE ON servicios_educativos.clase_por_hora
  FOR EACH ROW WHEN (
    (NEW.hora_llegada, NEW.id_tutor, NEW.id_estudiante) IS DISTINCT FROM (OLD.hora_llegada, OLD.id_tutor, OLD.id_estudiante)
    OR (OLD.hora_salida IS NOT NULL AND NEW.hora_salida IS DISTINCT FROM OLD.hora_salida))
  EXECUTE FUNCTION servicios_educativos.fn_clase_cobrada_no_se_mueve();

CREATE OR REPLACE TRIGGER trg_exigir_aula_al_crear BEFORE INSERT ON servicios_educativos.cita
  FOR EACH ROW EXECUTE FUNCTION servicios_educativos.fn_exigir_aula();
CREATE OR REPLACE TRIGGER trg_exigir_aula_al_cambiar BEFORE UPDATE ON servicios_educativos.cita
  FOR EACH ROW WHEN (NEW.id_aula IS DISTINCT FROM OLD.id_aula) EXECUTE FUNCTION servicios_educativos.fn_exigir_aula();

CREATE OR REPLACE FUNCTION contabilidad.fn_venta_sin_clase_de_cita()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_numero text;
  v_cita bigint;
BEGIN
  IF COALESCE(current_setting('cpa.agenda_motor', true), '') = 'si' THEN RETURN NEW; END IF;
  SELECT numero, id_cita INTO v_numero, v_cita FROM servicios_educativos.cita WHERE id_clase = NEW.id_clase_por_hora;
  IF FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_venta_clase_de_cita',
      MESSAGE = format('La clase %s se cobra desde el calendario, al cerrarla. El parte no la cobra otra vez.', v_numero),
      DETAIL = format('id_cita=%s', v_cita);
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_venta_sin_clase_de_cita BEFORE INSERT ON contabilidad.transaccion_venta
  FOR EACH ROW WHEN (NEW.id_clase_por_hora IS NOT NULL) EXECUTE FUNCTION contabilidad.fn_venta_sin_clase_de_cita();
CREATE OR REPLACE TRIGGER trg_venta_sin_clase_de_cita_al_cambiar BEFORE UPDATE ON contabilidad.transaccion_venta
  FOR EACH ROW WHEN (NEW.id_clase_por_hora IS DISTINCT FROM OLD.id_clase_por_hora AND NEW.id_clase_por_hora IS NOT NULL)
  EXECUTE FUNCTION contabilidad.fn_venta_sin_clase_de_cita();
