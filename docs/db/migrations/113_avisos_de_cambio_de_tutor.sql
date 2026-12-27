-- 113_avisos_de_cambio_de_tutor.sql
-- Propósito:
--   Cuando una clase pasa a otro tutor se enteran los dos: el que la recibe (CLASE_ASIGNADA) y el que la
--   deja (CLASE_QUITADA). Se guardan con el cambio, en la misma transacción.
--   Hablan de lo que pasó, no de cómo está la clase: por eso no llevan filas en `aviso_clase` y nadie los
--   retira ni los vuelve a escribir, tampoco la versión anterior de la API.
-- Datos: no modifica filas. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.aviso'], 'ACCESS EXCLUSIVE');

ALTER TABLE servicios_educativos.aviso DROP CONSTRAINT IF EXISTS aviso_tipo_check;
ALTER TABLE servicios_educativos.aviso ADD CONSTRAINT aviso_tipo_check CHECK (tipo = ANY (ARRAY['CLASE_PRONTO',
  'CLASE_EMPIEZA', 'CLASE_NO_INICIO', 'FALTA_ASISTENCIA', 'FALTA_CERRAR', 'CURSO_TERMINA', 'CLASE_ASIGNADA',
  'CLASE_QUITADA', 'PRUEBA']::text[]));
