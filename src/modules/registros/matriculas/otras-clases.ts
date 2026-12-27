import { AHORA } from '../../agenda/servicios/citas.lectura';
import type { Db } from '../../cobros/cobros.comun';

interface Cruce {
  fecha: string;
  desde: string;
  hasta: string;
  clase: string;
  cuantas: number;
}

/** Las clases del grupo que le caen encima de otra suya, particular o de curso. Se avisa; no impide matricular. */
export async function avisosDeHorario(db: Db, idCurso: string, idEstudiante: string): Promise<string[]> {
  const cruces = (await db.query(
    `SELECT x.*, COUNT(*) OVER ()::int AS cuantas FROM (
       SELECT DISTINCT ON (k.fecha, k.hora_inicio_real) to_char(k.fecha, 'DD/MM/YYYY') AS fecha, k.fecha AS dia,
              to_char(o.desde, 'HH24:MI') AS desde, to_char(o.hasta, 'HH24:MI') AS hasta, o.nombre AS clase
         FROM servicios_educativos.clase_curso k
         JOIN LATERAL (
           SELECT c.inicio AS desde, c.fin AS hasta, m.nombre
             FROM servicios_educativos.cita c JOIN servicios_educativos.cita_estudiante a USING (id_cita)
             JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
            WHERE a.id_estudiante = $2 AND a.estado <> 'RETIRADO' AND c.estado_registro = 'Activo' AND c.estado IN ('PROGRAMADA', 'EN_CURSO')
              AND c.inicio < k.fecha + k.hora_fin_real AND c.fin > k.fecha + k.hora_inicio_real
           UNION ALL
           SELECT s.fecha + s.hora_inicio_real, s.fecha + s.hora_fin_real, v.nombre_version
             FROM servicios_educativos.inscripcion_curso i JOIN servicios_educativos.clase_curso s USING (id_curso_version)
             JOIN servicios_educativos.curso_version v USING (id_curso_version)
            WHERE i.id_estudiante = $2 AND i.id_curso_version <> $1 AND i.estado = 'ACTIVA' AND LOWER(COALESCE(i.estado_registro, 'activo')) = 'activo'
              AND s.estado_registro IS NOT FALSE AND s.estado NOT IN ('Cancelada', 'Reprogramada') AND s.fecha = k.fecha
              AND s.hora_inicio_real < k.hora_fin_real AND s.hora_fin_real > k.hora_inicio_real) o ON true
        WHERE k.id_curso_version = $1 AND k.estado_registro IS NOT FALSE AND k.estado NOT IN ('Cancelada', 'Reprogramada')
          AND k.fecha + k.hora_fin_real > ${AHORA}
        ORDER BY k.fecha, k.hora_inicio_real, o.desde) x
      ORDER BY dia, desde LIMIT 3`,
    [idCurso, idEstudiante],
  )) as Cruce[];
  if (!cruces.length) return [];
  const avisos = cruces.map(
    ({ fecha, desde, hasta, clase }) => `El ${fecha} ya tiene otra clase a esa hora: ${clase}, de ${desde} a ${hasta}.`,
  );
  const mas = cruces[0].cuantas - cruces.length;
  return mas > 0 ? [...avisos, `Y ${mas === 1 ? 'otro día más' : `otros ${mas} días más`}.`] : avisos;
}
