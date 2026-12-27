import { Injectable } from '@nestjs/common';
import { ALUMNOS_DE_LA_CLASE, listaDeAsistencia, NO_VINO, VINO } from '../../tutoria/asistencia-curso';
import { MOMENTO_ASISTENCIA } from '../../tutoria/recursos-propios';
import { grupoDe } from '../../registros/dominio/grupo';
import { describir } from '../../registros/dominio/sesiones';
import { noEncontrado } from '../agenda.errores';
import { AHORA, instante } from '../servicios/citas.lectura';
import type { Db, SesionAgenda } from '../servicios/sesion-agenda.service';
import { leerCurso } from './curso-regla';
import { deudaDelCurso } from './deuda-del-curso';
import { sinClases } from './reparto';
import { leerSesiones, PAGADA, SE_CAMBIA, SE_CANCELA, VIVA } from './sesiones.repository';

export const NO_ESTA = 'Esa clase ya no está en tu calendario.';

interface SesionLeida {
  id: string;
  id_curso_version: string;
  version: number;
  curso: string;
  id_tutor: string | null;
  id_aula: string | null;
  fecha: string;
  hora_inicio: string;
  hora_fin: string;
  estado: string;
  modalidad: string | null;
  momento: 'PROGRAMADA' | 'EN_CURSO' | 'TERMINADA' | 'CANCELADA';
  inscritos: number;
  vinieron: number;
  no_vinieron: number;
  sin_marcar: number;
  /** Coordinación respondió que el tutor no estuvo: no se le paga. */
  sin_tutor: { motivo: string; por: string; en: string } | null;
}
interface Permitido {
  hoy: string;
  momento_asistencia: 'FUTURA' | 'ABIERTA' | 'PASADA';
  se_cambia: boolean;
  se_cancela: boolean;
  /** Ya está en un pago al tutor. */
  pagada: boolean;
}

/** El momento sale de la hora y no de un proceso: aunque nadie la inicie, la pantalla dice la verdad. */
const LEER = (condicion: string) => `
  SELECT cc.id_clase_curso::text AS id, cc.id_curso_version::text, COALESCE(cc.version_registro, 1) AS version,
         cv.nombre_version AS curso, cc.id_tutor::text, cc.id_aula::text, cc.fecha::text,
         to_char(cc.hora_inicio_real, 'HH24:MI') AS hora_inicio, to_char(cc.hora_fin_real, 'HH24:MI') AS hora_fin,
         cc.estado, cc.modalidad,
         CASE WHEN NOT ${VIVA('cc')} THEN 'CANCELADA' WHEN h.ahora < cc.fecha + cc.hora_inicio_real THEN 'PROGRAMADA'
              WHEN h.ahora < cc.fecha + cc.hora_fin_real THEN 'EN_CURSO' ELSE 'TERMINADA' END AS momento,
         a.inscritos, a.vinieron, a.no_vinieron, a.sin_marcar,
         CASE WHEN a.vinieron = 0 AND cc.estado IN ('Programada', 'En curso') THEN (SELECT json_build_object('motivo', x.motivo,
             'por', CONCAT_WS(' ', p.nombres, p.apellidos), 'en', ${instante('x.momento')})
             FROM servicios_educativos.clase_curso_sin_tutor x JOIN persona.persona p ON p.id_persona = x.id_usuario
            WHERE x.id_clase_curso = cc.id_clase_curso AND x.id_tutor = cc.id_tutor) END AS sin_tutor,
         ${MOMENTO_ASISTENCIA} AS momento_asistencia, h.ahora::date::text AS hoy, ${SE_CAMBIA('cc')} AS se_cambia, ${SE_CANCELA('cc')} AS se_cancela, ${PAGADA('cc')} AS pagada
    FROM servicios_educativos.clase_curso cc JOIN servicios_educativos.curso_version cv USING (id_curso_version)
   CROSS JOIN (SELECT ${AHORA} AS ahora) h
   CROSS JOIN LATERAL (
     SELECT COUNT(*)::int AS inscritos, COUNT(*) FILTER (WHERE s.estado_asistencia IN ${VINO})::int AS vinieron,
            COUNT(*) FILTER (WHERE s.estado_asistencia IN ${NO_VINO})::int AS no_vinieron,
            COUNT(*) FILTER (WHERE s.estado_asistencia IS NULL)::int AS sin_marcar
       FROM (${ALUMNOS_DE_LA_CLASE('cc')}) alumno
       LEFT JOIN servicios_educativos.asistencia_clase_curso s
         ON s.id_clase_curso = cc.id_clase_curso AND s.id_estudiante = alumno.id_estudiante AND s.estado_registro IS NOT FALSE) a
   WHERE cc.estado_registro IS NOT FALSE AND ${condicion}
   ORDER BY cc.fecha, cc.hora_inicio_real, cc.id_clase_curso`;

/** Las clases de curso tal como salen en el calendario y en su ficha. */
@Injectable()
export class SesionCursoLectura {
  async enRango(db: Db, sesion: SesionAgenda, rango: [string, string]) {
    const filas = await this.leer(db, sesion, 'cc.fecha BETWEEN $2 AND $3', rango);
    return filas.map((fila) => presentar(sesion, fila));
  }

  /** Ya dadas, con la asistencia anotada y sin ningún alumno. */
  async sinAlumnos(db: Db, sesion: SesionAgenda) {
    const condicion = `cc.estado IN ('Programada', 'En curso') AND a.vinieron = 0 AND a.no_vinieron > 0 AND NOT ${PAGADA('cc')}`;
    return (await this.leer(db, sesion, condicion, [])).map((fila) => presentar(sesion, fila));
  }

  /** La ficha: la clase, cómo se repite su curso y quiénes vinieron. */
  async una(db: Db, sesion: SesionAgenda, id: string) {
    const [fila] = /^[1-9]\d{0,17}$/.test(id) ? await this.leer(db, sesion, 'cc.id_clase_curso = $2', [id]) : [];
    const curso = fila && (await leerCurso(db, fila.id_curso_version));
    if (!curso) throw noEncontrado(NO_ESTA);
    const { inscritos, vinieron, no_vinieron, sin_marcar, id_tutor, id_aula, ...clase } = presentar(sesion, fila);
    const [lugar] = (await db.query(
      `SELECT (SELECT json_build_object('id', t.id_tutor::text, 'nombre', CONCAT_WS(' ', p.nombres, p.apellidos))
                 FROM persona.persona_tutor t JOIN persona.persona p USING (id_persona) WHERE t.id_tutor = $2) AS tutor,
              (SELECT json_build_object('id', e.id_espacio::text, 'nombre', e.nombre) FROM infraestructura.espacio e WHERE e.id_espacio = $3) AS aula,
              n.numero, n.total
         FROM (SELECT MAX(x.numero) FILTER (WHERE x.id_clase_curso = $1)::int AS numero, COUNT(*)::int AS total
                 FROM (SELECT cc.id_clase_curso, ROW_NUMBER() OVER (ORDER BY cc.fecha, cc.hora_inicio_real, cc.id_clase_curso) AS numero
                         FROM servicios_educativos.clase_curso cc
                        WHERE cc.id_curso_version = $4 AND cc.estado_registro IS NOT FALSE AND ${VIVA('cc')}) x) n`,
      [id, id_tutor, id_aula, curso.id],
    )) as Array<{ tutor: object | null; aula: object | null; numero: number | null; total: number }>;
    const vivas = (await leerSesiones(db, curso.id)).filter(({ viva }) => viva);
    const alumnos = await listaDeAsistencia(db, id);
    // Al tutor no se le dice quién debe.
    const deuda = sesion.soloLoMio ? null : await deudaDelCurso(db, curso.id);
    return {
      ...clase,
      curso: curso.nombre,
      grupo: grupoDe(curso.nombre, curso.nombreVersion),
      tutor: lugar.tutor,
      aula: lugar.aula,
      repeticion: curso.turnos.length
        ? {
            dias: curso.turnos,
            cada_semanas: curso.cadaSemanas,
            termina: curso.tras ? { tras: curso.tras } : { fecha: curso.fin },
            sin_clases: sinClases(curso, vivas, fila.hoy).suyos,
            texto: describir(curso),
          }
        : null,
      clase_numero: lugar.numero,
      clases_total: lugar.total,
      version_curso: curso.version,
      asistencia: { inscritos, vinieron, no_vinieron, sin_marcar, tomada: vinieron + no_vinieron > 0 },
      alumnos: alumnos.map(({ id_estudiante, nombre, estado_asistencia, observaciones }) => ({
        ...{ id_estudiante: String(id_estudiante), nombre, estado_asistencia, observaciones },
        ...(deuda && { debe: deuda.get(String(id_estudiante)) ?? null }),
      })),
    };
  }

  /** `$1` es el tutor cuando solo ve lo suyo. */
  private leer(db: Db, { soloLoMio, idTutor }: SesionAgenda, condicion: string, valores: unknown[]) {
    return db.query(LEER(`($1::bigint IS NULL OR cc.id_tutor = $1) AND ${condicion}`), [
      soloLoMio ? idTutor : null,
      ...valores,
    ]) as Promise<Array<SesionLeida & Permitido>>;
  }
}

/** Una ayuda para la pantalla: cada acción se vuelve a comprobar al hacerla. */
function presentar(
  sesion: SesionAgenda,
  { hoy: _hoy, momento_asistencia: cuando, se_cambia, se_cancela, pagada, ...fila }: SesionLeida & Permitido,
) {
  const anota = sesion.soloLoMio
    ? cuando === 'ABIERTA' && sesion.puede('TUTORIA.ASISTENCIA.REGISTRAR')
    : cuando !== 'FUTURA' && sesion.puede('SERVICIOS_EDUCATIVOS.ASISTENCIA_CLASE_CURSO.UPDATE');
  const cambia = !sesion.soloLoMio && sesion.puede('SERVICIOS_EDUCATIVOS.CLASE_CURSO.UPDATE');
  const nadieVino = fila.momento === 'TERMINADA' && fila.no_vinieron > 0 && fila.vinieron + fila.sin_marcar === 0;
  const acciones = [
    ...(anota && fila.momento !== 'CANCELADA' && fila.inscritos ? ['ASISTENCIA'] : []),
    ...(cambia && se_cambia ? ['EDITAR'] : []),
    ...(cambia && se_cancela ? ['CANCELAR'] : []),
    // No vino ningún alumno: coordinación responde si el tutor estuvo. Si estuvo se le paga; se puede corregir.
    ...(cambia && nadieVino && fila.id_tutor && !pagada
      ? [...(fila.estado === 'Dictada' ? [] : ['TUTOR_ESTUVO']), ...(fila.sin_tutor ? [] : ['TUTOR_NO_ESTUVO'])]
      : []),
  ];
  return { ...fila, acciones };
}
