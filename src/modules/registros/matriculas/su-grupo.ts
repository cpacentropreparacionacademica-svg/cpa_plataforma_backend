/**
 * Las clases de su grupo, y las del grupo del mismo curso del que vino: ahí ya no tiene matrícula, y lo que asistió
 * sigue contando como suyo.
 */
export const suGrupo = (
  clase: string,
  idCurso: string,
  idEstudiante: string,
) => `(${clase}.id_curso_version = ${idCurso} OR (
  ${clase}.id_curso_version IN (SELECT o.id_curso_version FROM servicios_educativos.curso_version o
     JOIN servicios_educativos.curso_version v USING (id_producto_educativo) WHERE v.id_curso_version = ${idCurso})
  AND EXISTS (SELECT 1 FROM servicios_educativos.inscripcion_curso g
     WHERE g.id_curso_version = ${idCurso} AND g.id_estudiante = ${idEstudiante} AND g.grupo_desde IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM servicios_educativos.inscripcion_curso otra
     WHERE otra.id_curso_version = ${clase}.id_curso_version AND otra.id_estudiante = ${idEstudiante})))`;
