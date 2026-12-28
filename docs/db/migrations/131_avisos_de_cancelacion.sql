-- 131_avisos_de_cancelacion.sql
-- Propósito:
--   Si se cancela o suspende una clase, su tutor se entera (CLASE_CANCELADA); si eso se deshace, también
--   (CLASE_REPUESTA). Como los de la 113, se guardan con el cambio y hablan de lo que pasó: no llevan filas en
--   `aviso_clase` y nadie los retira ni los vuelve a escribir.
-- Datos: no modifica filas. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.aviso'], 'ACCESS EXCLUSIVE');

-- Con todos los de la 118: esta lista reemplaza a la suya.
ALTER TABLE servicios_educativos.aviso DROP CONSTRAINT IF EXISTS aviso_tipo_check;
ALTER TABLE servicios_educativos.aviso ADD CONSTRAINT aviso_tipo_check CHECK (tipo = ANY (ARRAY['CLASE_PRONTO',
  'CLASE_EMPIEZA', 'CLASE_NO_INICIO', 'FALTA_ASISTENCIA', 'FALTA_CERRAR', 'CURSO_TERMINA', 'CLASE_ASIGNADA',
  'CLASE_QUITADA', 'CLASE_CANCELADA', 'CLASE_REPUESTA', 'BAJA_CON_CLASES', 'PROMESA_VENCE', 'PRUEBA']::text[]));
