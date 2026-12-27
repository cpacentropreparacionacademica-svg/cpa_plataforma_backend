import { Injectable } from '@nestjs/common';
import { SE_CANCELA } from '../cursos/sesiones.repository';
import { ALUMNOS_DE_LA_CLASE } from '../../tutoria/asistencia-curso';
import { CIERRE_DEL_TUTOR } from './citas.lectura';
import type { Db } from './sesion-agenda.service';

export interface ClaseEnRango {
  id: string;
  /** La materia o el curso. */
  nombre: string;
  fecha: string;
  hora_inicio: string;
  hora_fin: string;
  tutor: string | null;
  aula: string | null;
  alumnos: number;
}
export interface ClasesEnRango {
  citas: ClaseEnRango[];
  sesiones: ClaseEnRango[];
}
export interface Lugar {
  desde: string;
  hasta: string;
  /** Solo las de ese tutor o esa aula. */
  recurso?: { tipo: 'TUTOR' | 'AULA'; id: string };
}

const PERSONA = `CONCAT_WS(' ', p.nombres, p.apellidos)`;

/**
 * Las clases y sesiones de curso por dar en un rango, para decir cuáles caen en un feriado, un bloqueo o un
 * paro. Cuenta también la que inició el reloj y nadie tocó: ese día no se está dando.
 */
@Injectable()
export class ClasesEnRangoService {
  /** `desde` y `hasta`: momentos, sin incluir el último. */
  async leer(db: Db, { desde, hasta, recurso }: Lugar): Promise<ClasesEnRango> {
    const valores = [desde, hasta, recurso?.tipo ?? null, recurso?.id ?? null];
    const suyo = (x: string) =>
      `($3::text IS NULL OR CASE $3 WHEN 'TUTOR' THEN ${x}.id_tutor ELSE ${x}.id_aula END = $4::bigint)`;
    const citas = (await db.query(
      `SELECT c.id_cita::text AS id, m.nombre, c.inicio::date::text AS fecha, to_char(c.inicio, 'HH24:MI') AS hora_inicio,
                to_char(c.fin, 'HH24:MI') AS hora_fin, ${PERSONA} AS tutor, e.nombre AS aula,
                (SELECT COUNT(*)::int FROM servicios_educativos.cita_estudiante a WHERE a.id_cita = c.id_cita AND a.estado <> 'RETIRADO') AS alumnos
           FROM servicios_educativos.cita c JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
           JOIN infraestructura.espacio e ON e.id_espacio = c.id_aula
           JOIN persona.persona_tutor t ON t.id_tutor = c.id_tutor JOIN persona.persona p USING (id_persona)
          WHERE c.estado_registro = 'Activo' AND c.inicio < $2::timestamp AND c.fin > $1::timestamp AND ${suyo('c')}
            AND (c.estado = 'PROGRAMADA' OR (c.estado = 'EN_CURSO' AND c.iniciada_sola AND NOT ${CIERRE_DEL_TUTOR('c')}))
          ORDER BY c.inicio, c.id_cita`,
      valores,
    )) as ClaseEnRango[];
    const sesiones = (await db.query(
      `SELECT cc.id_clase_curso::text AS id, cv.nombre_version AS nombre, cc.fecha::text, to_char(cc.hora_inicio_real, 'HH24:MI') AS hora_inicio,
                to_char(cc.hora_fin_real, 'HH24:MI') AS hora_fin, NULLIF(${PERSONA}, '') AS tutor, e.nombre AS aula,
                (SELECT COUNT(*)::int FROM (${ALUMNOS_DE_LA_CLASE('cc')}) x) AS alumnos
           FROM servicios_educativos.clase_curso cc JOIN servicios_educativos.curso_version cv USING (id_curso_version)
           LEFT JOIN infraestructura.espacio e ON e.id_espacio = cc.id_aula
           LEFT JOIN persona.persona_tutor t ON t.id_tutor = cc.id_tutor LEFT JOIN persona.persona p ON p.id_persona = t.id_persona
          WHERE cc.estado_registro IS NOT FALSE AND ${SE_CANCELA('cc')} AND cc.fecha + cc.hora_inicio_real < $2::timestamp
            AND cc.fecha + cc.hora_fin_real > $1::timestamp AND ${suyo('cc')}
          ORDER BY cc.fecha, cc.hora_inicio_real, cc.id_clase_curso`,
      valores,
    )) as ClaseEnRango[];
    return { citas, sesiones };
  }
}
