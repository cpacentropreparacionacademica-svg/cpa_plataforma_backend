-- 035_clase_motivos_y_horas.sql
-- Propósito:
--   1. Admitir los ocho motivos de clase acordados con el centro.
--   2. Guardar la hora de salida igual que la de llegada: como hora de pared del
--      negocio (America/La_Paz), sin zona.
--
-- Por qué:
--   * La lista solo admitía tres motivos y el parte de clases ofrece ocho.
--   * `hora_llegada` es `timestamp` y `hora_salida` era `timestamptz`. Restar una de
--     otra dependía de la zona de la sesión que hiciera la cuenta, así que la duración
--     de una clase (y lo que se paga al tutor) cambiaba según quién consultara.
--
-- Datos: no se pierde ni se reescribe ninguna clase. La conversión usa la zona de la
-- sesión que migra, que es la misma con la que se guardaron las horas: conserva la hora
-- de pared y la duración.

BEGIN;

ALTER TABLE servicios_educativos.clase_por_hora
  DROP CONSTRAINT IF EXISTS clase_por_hora_motivo_check;
ALTER TABLE servicios_educativos.clase_por_hora
  ADD CONSTRAINT clase_por_hora_motivo_check CHECK (motivo = ANY (ARRAY[
    'NIVELACIÓN', 'APOYO', 'REFORZAMIENTO', 'AVANCE',
    'RECUPERACIÓN', 'EXAMEN', 'PRÁCTICO', 'OTRO'
  ]::text[])) NOT VALID;

-- Si quedó una clase antigua con otro motivo, la regla se exige a lo nuevo y se avisa: un
-- dato viejo no puede detener el despliegue ni se reclasifica por su cuenta.
DO $$
BEGIN
  ALTER TABLE servicios_educativos.clase_por_hora VALIDATE CONSTRAINT clase_por_hora_motivo_check;
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'Hay clases con un motivo fuera de la lista: ver docs/db/diagnostico-ventas-tienda-cuentas.sql.';
END $$;

-- La vista se recrea porque depende del tipo de la columna; sus permisos se conservan.
CREATE TEMP TABLE tmp_permisos_vista ON COMMIT DROP AS
SELECT a.grantee, a.privilege_type
  FROM pg_class c, aclexplode(c.relacl) a
 WHERE c.oid = to_regclass('contabilidad.v_pendientes_pago_tutor') AND a.grantee <> c.relowner;

DO $$
BEGIN
  IF (SELECT data_type FROM information_schema.columns
       WHERE table_schema = 'servicios_educativos'
         AND table_name = 'clase_por_hora'
         AND column_name = 'hora_salida') = 'timestamp with time zone' THEN
    DROP VIEW IF EXISTS contabilidad.v_pendientes_pago_tutor;
    ALTER TABLE servicios_educativos.clase_por_hora
      ALTER COLUMN hora_salida TYPE timestamp without time zone
      USING hora_salida AT TIME ZONE current_setting('TimeZone');
  END IF;
END $$;

COMMENT ON COLUMN servicios_educativos.clase_por_hora.hora_llegada IS
  'Hora de pared en America/La_Paz, sin zona.';
COMMENT ON COLUMN servicios_educativos.clase_por_hora.hora_salida IS
  'Hora de pared en America/La_Paz, sin zona.';

CREATE OR REPLACE VIEW contabilidad.v_pendientes_pago_tutor AS
SELECT cph.id_clase,
       cph.id_tutor,
       cph.hora_llegada,
       cph.hora_salida,
       (EXTRACT(EPOCH FROM (cph.hora_salida - cph.hora_llegada)) / 60.0) AS minutos_real,
       pt.pago_por_hora AS tarifa_hora_actual
  FROM servicios_educativos.clase_por_hora cph
  JOIN persona.persona_tutor pt ON pt.id_tutor = cph.id_tutor
  LEFT JOIN contabilidad.pago_tutor_detalle d ON d.id_clase = cph.id_clase
 WHERE cph.estado_operativo = 'CERRADA'
   AND d.id_pago_tutor_detalle IS NULL;

DO $$
DECLARE
  v record;
BEGIN
  FOR v IN SELECT * FROM tmp_permisos_vista LOOP
    EXECUTE format('GRANT %s ON contabilidad.v_pendientes_pago_tutor TO %s', v.privilege_type,
                   CASE WHEN v.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(v.grantee)) END);
  END LOOP;
END $$;

COMMIT;
