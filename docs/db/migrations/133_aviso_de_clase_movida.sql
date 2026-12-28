-- 133_aviso_de_clase_movida.sql
-- Propósito:
--   Si a un tutor le cambian la hora o el día de una clase, se entera en ese momento (CLASE_MOVIDA). Como los
--   de la 113 y la 131, se guarda con el cambio y habla de lo que pasó: no lleva filas en `aviso_clase`.
-- Datos: no modifica filas. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.aviso'], 'ACCESS EXCLUSIVE');

-- Con todos los de la 131: esta lista reemplaza a la suya.
ALTER TABLE servicios_educativos.aviso DROP CONSTRAINT IF EXISTS aviso_tipo_check;
ALTER TABLE servicios_educativos.aviso ADD CONSTRAINT aviso_tipo_check CHECK (tipo = ANY (ARRAY['CLASE_PRONTO',
  'CLASE_EMPIEZA', 'CLASE_NO_INICIO', 'FALTA_ASISTENCIA', 'FALTA_CERRAR', 'CURSO_TERMINA', 'CLASE_ASIGNADA',
  'CLASE_QUITADA', 'CLASE_MOVIDA', 'CLASE_CANCELADA', 'CLASE_REPUESTA', 'BAJA_CON_CLASES', 'PROMESA_VENCE',
  'PRUEBA']::text[]));
