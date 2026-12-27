-- 112_tema_nota_y_repeticion.sql
-- Propósito:
--   * Se agenda con el tema y el subtema, y el precio no cambia por eso: la tarifa es de la materia. Si una
--     materia tuviera dos tarifas desde el mismo día, vale la de su fila general, se elija el tema que se
--     elija. Antes desempataba el tema de la clase.
--   * `cita.nota`: una indicación para la clase, que leen su tutor y coordinación.
--   * `cita_serie.cada_semanas` y `termina_tras`: una clase particular se repite igual que un curso, cada
--     tantas semanas y hasta una fecha o tras un número de clases.
--   * Se puede elegir solo el tema: cada materia y tema activos tienen su fila sin subtema (`General`), como
--     la 060 hizo con cada materia. El catálogo no guarda otro dato obligatorio que copiar.
--
-- Convive con la versión anterior de la API: las columnas nuevas admiten lo que ella no escribe.
-- Datos: agrega las filas de tema que faltan y no modifica ninguna. Las series que ya existen son semanales y terminan en su fecha. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.cita_serie', 'servicios_educativos.cita'],
  'ACCESS EXCLUSIVE');

CREATE OR REPLACE FUNCTION servicios_educativos.fn_tarifa_clase(
  p_materia bigint, p_tutor bigint, p_estudiante bigint, p_fecha date
) RETURNS TABLE (id_tarifa_clase bigint, precio_hora numeric)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT t.id_tarifa_clase, t.precio_hora
    FROM servicios_educativos.tarifa_clase t
    LEFT JOIN servicios_educativos.materia_tree de_tarifa ON de_tarifa.id_tree = t.id_materia_tree
    LEFT JOIN servicios_educativos.materia_tree de_clase ON de_clase.id_tree = p_materia
   WHERE LOWER(COALESCE(t.estado_registro, 'activo')) = 'activo'
     AND t.vigente_desde <= p_fecha AND COALESCE(t.vigente_hasta, p_fecha) >= p_fecha
     AND (t.id_estudiante = p_estudiante OR t.id_tutor = p_tutor OR de_tarifa.nombre = de_clase.nombre
          OR num_nonnulls(t.id_materia_tree, t.id_tutor, t.id_estudiante) = 0)
   ORDER BY (t.id_estudiante IS NOT NULL) DESC, (t.id_tutor IS NOT NULL) DESC,
            (t.id_materia_tree IS NOT NULL) DESC, t.vigente_desde DESC,
            COALESCE(de_tarifa.tema = 'General' AND de_tarifa.subtema = 'General', false) DESC, t.id_tarifa_clase DESC
   LIMIT 1
$fn$;

-- La que ya exista queda como está, también si alguien la dio de baja.
INSERT INTO servicios_educativos.materia_tree (nombre, tema, subtema)
SELECT DISTINCT nombre, tema, 'General' FROM servicios_educativos.materia_tree
 WHERE estado_registro IS NOT FALSE AND tema <> 'General'
 ORDER BY nombre, tema
ON CONFLICT (nombre, tema, subtema) DO NOTHING;

ALTER TABLE servicios_educativos.cita ADD COLUMN IF NOT EXISTS nota varchar(300);
ALTER TABLE servicios_educativos.cita DROP CONSTRAINT IF EXISTS ck_cita_nota;
ALTER TABLE servicios_educativos.cita ADD CONSTRAINT ck_cita_nota CHECK (btrim(nota) <> '');
COMMENT ON COLUMN servicios_educativos.cita.nota IS 'Indicación para la clase. La leen su tutor y coordinación.';

ALTER TABLE servicios_educativos.cita_serie
  ADD COLUMN IF NOT EXISTS cada_semanas smallint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS termina_tras smallint;
ALTER TABLE servicios_educativos.cita_serie
  DROP CONSTRAINT IF EXISTS ck_cita_serie_repeticion;
ALTER TABLE servicios_educativos.cita_serie
  ADD CONSTRAINT ck_cita_serie_repeticion CHECK (cada_semanas BETWEEN 1 AND 8 AND termina_tras > 0);
COMMENT ON COLUMN servicios_educativos.cita_serie.termina_tras IS
  'Se eligió por número de clases y no por fecha. `hasta` es entonces el día de la última.';
