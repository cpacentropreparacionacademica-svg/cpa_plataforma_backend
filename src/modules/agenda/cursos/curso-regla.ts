import { DIAS, Regla, Turno } from '../../registros/dominio/sesiones';
import { guardarHorario } from '../../registros/dominio/repeticion';
import { VIVA } from './sesiones.repository';
import type { Db } from '../servicios/sesion-agenda.service';

/** Un curso con su repetición. `tras` son las clases que tiene de verdad: cancelar una lo baja. */
export interface CursoRegla extends Omit<Regla, 'fin' | 'base'> {
  id: string;
  version: number;
  activo: boolean;
  nombre: string;
  nombreVersion: string;
  idHorario: string | null;
  inicio: string | null;
  fin: string | null;
  base: string | null;
}

/** Con `bloquear`, el curso no cambia ni se matricula a nadie en él hasta terminar. */
export async function leerCurso(db: Db, id: string, bloquear = false): Promise<CursoRegla | undefined> {
  if (bloquear) {
    await db.query(`SELECT 1 FROM servicios_educativos.curso_version WHERE id_curso_version = $1 FOR UPDATE`, [id]);
  }
  const [curso] = (await db.query(
    `SELECT cv.id_curso_version::text AS id, COALESCE(cv.version_registro, 1) AS version, cv.estado_registro IS NOT FALSE AS activo, pe.nombre, cv.nombre_version AS "nombreVersion",
            cv.id_horario::text AS "idHorario", cv.fecha_inicio::text AS inicio, cv.fecha_fin::text AS fin,
            cv.cada_semanas AS "cadaSemanas", 
            CASE WHEN cv.termina_tras IS NOT NULL THEN (
              SELECT NULLIF(COUNT(*), 0)::int FROM servicios_educativos.clase_curso k
               WHERE k.id_curso_version = cv.id_curso_version AND k.estado_registro IS NOT FALSE AND ${VIVA('k')}) END AS tras,
            cv.sin_clases::text[] AS sin,
            COALESCE(cv.rige_desde, cv.fecha_inicio)::text AS base,
            COALESCE((SELECT json_agg(json_build_object('dia', d.dia, 'desde', to_char(d.desde, 'HH24:MI'), 'hasta', to_char(d.hasta, 'HH24:MI')) ORDER BY d.orden)
                        FROM servicios_educativos.horarios h
                       CROSS JOIN LATERAL (VALUES ${DIAS.map((dia, i) => `(${i}, '${dia}', h.hora_inicio_${dia}, h.hora_fin_${dia})`).join(', ')})
                          AS d(orden, dia, desde, hasta)
                       WHERE h.id_horario = cv.id_horario AND d.desde IS NOT NULL AND d.hasta IS NOT NULL), '[]') AS turnos
       FROM servicios_educativos.curso_version cv JOIN servicios_educativos.producto_educativo pe USING (id_producto_educativo)
      WHERE cv.id_curso_version = $1`,
    [id],
  )) as CursoRegla[];
  return curso;
}

/** Los días y horas cambian sobre su mismo horario, salvo que otro curso también lo use. */
export async function guardarRegla(db: Db, actor: string, antes: CursoRegla, regla: CursoRegla): Promise<void> {
  let idHorario = antes.idHorario;
  if (distintos(antes, regla)) {
    const [{ propio }] = (await db.query(
      `SELECT count(*) = 1 AS propio FROM servicios_educativos.curso_version WHERE id_horario = $1`,
      [idHorario],
    )) as Array<{ propio: boolean }>;
    idHorario = await guardarHorario(db, actor, regla.turnos, regla.cadaSemanas, propio ? idHorario : null);
  }
  await db.query(
    `UPDATE servicios_educativos.curso_version
        SET id_horario = $2, fecha_inicio = $3, fecha_fin = $4, cada_semanas = $5, termina_tras = $6, sin_clases = $7::date[],
            rige_desde = $8, id_usuario_modificacion = $9
      WHERE id_curso_version = $1`,
    [
      ...[antes.id, idHorario, regla.inicio, regla.fin, regla.cadaSemanas, regla.tras],
      ...[[...new Set(regla.sin)].sort(), regla.base, actor],
    ],
  );
}

const huella = ({ turnos, cadaSemanas }: { turnos: Turno[]; cadaSemanas: number }) =>
  JSON.stringify([
    cadaSemanas,
    [...turnos]
      .sort((a, b) => DIAS.indexOf(a.dia) - DIAS.indexOf(b.dia))
      .map(({ dia, desde, hasta }) => [dia, desde, hasta]),
  ]);
const distintos = (a: CursoRegla, b: CursoRegla) => huella(a) !== huella(b);
