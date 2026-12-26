-- 047_progreso_de_tutoriales.sql
-- Propósito:
--   Guardar el avance de cada usuario en los tutoriales de la plataforma, para que lo continúe
--   desde otro equipo. El catálogo de tutoriales vive en la pantalla; aquí solo va el avance.
--
-- Convivencia: la auditoría (050) incorpora todas las tablas que ya existan. Si se aplicó antes
-- que esta migración, la tabla se incorpora aquí.
--
-- Datos: tabla nueva. Además corrige la descripción sembrada de un producto, que nombraba una
-- tabla del sistema; si alguien ya la cambió, no se toca. Idempotente.

-- Con la API en marcha se espera el turno sin trabar a nadie. La función nace en la 050: en una
-- base nueva, donde esta migración corre antes, todavía no hay a quién esperar.
DO $do$
BEGIN
  IF to_regprocedure('infraestructura.fn_bloquear_para_migrar(text[], text)') IS NOT NULL THEN
    PERFORM infraestructura.fn_bloquear_para_migrar(ARRAY['persona.persona', 'servicios_educativos.producto_educativo'], 'SHARE ROW EXCLUSIVE');
  END IF;
END $do$;

CREATE TABLE IF NOT EXISTS seguridad.tutorial_progreso (
  id_persona               bigint       NOT NULL REFERENCES persona.persona (id_persona) ON DELETE CASCADE,
  tutorial_id              varchar(100) NOT NULL CHECK (tutorial_id <> ''),
  version                  varchar(20)  NOT NULL CHECK (version <> ''),
  estado                   varchar(15)  NOT NULL CHECK (estado IN ('pendiente', 'en_progreso', 'completado', 'omitido')),
  paso_actual_id           varchar(100),
  paso_actual_indice       integer      NOT NULL DEFAULT 0 CHECK (paso_actual_indice >= 0),
  fecha_inicio             timestamptz,
  fecha_fin                timestamptz,
  fecha_ultima_interaccion timestamptz  NOT NULL DEFAULT now(),
  repeticiones             integer      NOT NULL DEFAULT 0 CHECK (repeticiones >= 0),
  PRIMARY KEY (id_persona, tutorial_id)
);
COMMENT ON TABLE seguridad.tutorial_progreso IS 'Avance de cada usuario en los tutoriales de la plataforma.';

DO $do$
BEGIN
  IF to_regprocedure('seguridad.fn_auditar_tabla(regclass, text[])') IS NOT NULL THEN
    PERFORM seguridad.fn_auditar_tabla('seguridad.tutorial_progreso'::regclass);
  END IF;
END $do$;

UPDATE servicios_educativos.producto_educativo
   SET descripcion = 'Servicio base de clase particular por hora. La materia, el tema y el subtema se eligen al registrar la clase.'
 WHERE descripcion = 'Servicio base de clase particular por hora. La materia, tema y subtema se definen en materia_tree.';
