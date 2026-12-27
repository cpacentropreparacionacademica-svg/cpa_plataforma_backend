import { Injectable } from '@nestjs/common';
import { DIAS } from '../../registros/dominio/sesiones';
import { aHora, aMinutos, aMomento, diaDeSemana, diasEntre } from '../dominio/fechas';
import type { Plan } from '../dominio/tipos';
import type { Db } from './sesion-agenda.service';

export interface Aviso {
  fecha: string;
  tipo: 'FERIADO' | 'FUERA_DE_DISPONIBILIDAD' | 'ATRASADA' | 'CURSO_PREVISTO' | 'POSIBLE_DUPLICADA' | 'SIN_TARIFA';
  mensaje: string;
}

interface Tramo {
  dia: number;
  inicio: number;
  fin: number;
}

/** ¿La clase cabe entera en lo que el tutor declaró? Dos tramos que se tocan cuentan como uno. */
export function dentroDeTramos({ inicio, fin }: Pick<Plan, 'inicio' | 'fin'>, tramos: Omit<Tramo, 'dia'>[]): boolean {
  let hasta = inicio;
  for (const tramo of [...tramos].sort((a, b) => a.inicio - b.inicio)) {
    if (tramo.inicio <= hasta && tramo.fin > hasta) hasta = tramo.fin;
  }
  return hasta >= fin;
}

/** Lo que conviene saber antes de guardar. Nada de esto impide agendar. */
@Injectable()
export class AvisosService {
  async de(db: Db, planes: Plan[], ahora: string): Promise<Aviso[]> {
    const fechas = planes.map(({ fecha }) => fecha);
    const [feriados, tramos, cursos, dictadas] = [
      (await db.query(
        `SELECT fecha::text, nombre FROM servicios_educativos.feriado
          WHERE LOWER(estado_registro) = 'activo' AND fecha = ANY ($1::date[])`,
        [fechas],
      )) as Array<{ fecha: string; nombre: string }>,
      await this.tramos(db, planes[0].idTutor),
      await this.cursosPrevistos(db, planes),
      await this.registradasConElParte(db, planes, ahora),
    ];
    const feriadoDe = new Map(feriados.map(({ fecha, nombre }) => [fecha, nombre]));
    const avisos: Aviso[] = [];
    for (const plan of planes) {
      const { fecha } = plan;
      const feriado = feriadoDe.get(fecha);
      if (feriado) avisos.push({ fecha, tipo: 'FERIADO', mensaje: feriado });
      if (
        tramos.length &&
        !dentroDeTramos(
          plan,
          tramos.filter(({ dia }) => dia === diaDeSemana(fecha)),
        )
      ) {
        avisos.push({
          fecha,
          tipo: 'FUERA_DE_DISPONIBILIDAD',
          mensaje: 'Queda fuera del horario que declaró el tutor',
        });
      }
      if (aMomento(fecha, plan.inicio) < ahora) {
        avisos.push({ fecha, tipo: 'ATRASADA', mensaje: 'La clase ya pasó: quedará marcada como atrasada' });
      }
      avisos.push(...cursos.filter((curso) => curso.fecha === fecha), ...dictadas.filter((x) => x.fecha === fecha));
    }
    return avisos;
  }

  private async tramos(db: Db, idTutor: string): Promise<Tramo[]> {
    const filas = (await db.query(
      `SELECT dia, hora_inicio::text, hora_fin::text FROM servicios_educativos.tutor_disponibilidad WHERE id_tutor = $1`,
      [idTutor],
    )) as Array<{ dia: number; hora_inicio: string; hora_fin: string }>;
    return filas.map(({ dia, hora_inicio, hora_fin }) => ({
      dia,
      inicio: aMinutos(hora_inicio),
      fin: aMinutos(hora_fin),
    }));
  }

  /**
   * El horario semanal de un curso no dice aula ni tutor de cada día, así que no bloquea. Se
   * avisa si el tutor lo dicta o si un alumno está inscrito.
   */
  private async cursosPrevistos(db: Db, planes: Plan[]): Promise<Aviso[]> {
    const filas = (await db.query(
      `SELECT cv.nombre_version AS curso, cv.fecha_inicio::text AS desde, cv.fecha_fin::text AS hasta,
              cv.cada_semanas AS cada, date_trunc('week', COALESCE(cv.semana_base, cv.fecha_inicio))::date::text AS semana,
              d.dia, d.inicio::text, d.fin::text, alumno.nombre AS alumno
         FROM servicios_educativos.curso_version cv
         JOIN servicios_educativos.horarios h ON h.id_horario = cv.id_horario AND h.estado_registro IS NOT FALSE
        CROSS JOIN LATERAL (VALUES ${DIAS.map((dia, i) => `(${i + 1}, h.hora_inicio_${dia}, h.hora_fin_${dia})`).join(', ')}) AS d(dia, inicio, fin)
        CROSS JOIN LATERAL (
          SELECT NULL::text AS nombre WHERE EXISTS (
            SELECT 1 FROM servicios_educativos.clase_curso cc
             WHERE cc.id_curso_version = cv.id_curso_version AND cc.id_tutor = $1 AND cc.estado_registro IS NOT FALSE)
          UNION ALL
          SELECT CONCAT_WS(' ', p.nombres, p.apellidos) FROM servicios_educativos.inscripcion_curso i
            JOIN persona.persona p ON p.id_persona = i.id_estudiante
           WHERE i.id_curso_version = cv.id_curso_version AND i.estado = 'ACTIVA' AND i.id_estudiante = ANY ($2::bigint[])
             AND LOWER(COALESCE(i.estado_registro, 'activo')) = 'activo') alumno
        WHERE cv.estado_registro IS NOT FALSE AND d.inicio IS NOT NULL AND d.fin IS NOT NULL
          AND COALESCE(cv.fecha_inicio, $4::date) <= $4::date AND COALESCE(cv.fecha_fin, $3::date) >= $3::date`,
      [planes[0].idTutor, planes[0].alumnos, planes[0].fecha, planes[planes.length - 1].fecha],
    )) as Array<{
      curso: string;
      desde: string | null;
      hasta: string | null;
      cada: number;
      semana: string | null;
      dia: number;
      inicio: string;
      fin: string;
      alumno: string | null;
    }>;
    return planes.flatMap(({ fecha, inicio, fin }) =>
      filas
        .filter(
          (fila) =>
            fila.dia === diaDeSemana(fecha) &&
            (fila.desde ?? fecha) <= fecha &&
            (fila.hasta ?? fecha) >= fecha &&
            Math.floor(diasEntre(fila.semana ?? fecha, fecha) / 7) % fila.cada === 0 &&
            aMinutos(fila.inicio) < fin &&
            aMinutos(fila.fin) > inicio,
        )
        .map(
          (fila): Aviso => ({
            fecha,
            tipo: 'CURSO_PREVISTO',
            mensaje: `${fila.alumno ?? 'El tutor'} tiene el curso ${fila.curso} de ${aHora(aMinutos(fila.inicio))} a ${aHora(aMinutos(fila.fin))}`,
          }),
        ),
    );
  }

  /** Una clase ya anotada con el parte a esa hora: registrarla otra vez la pagaría dos veces. */
  private async registradasConElParte(db: Db, planes: Plan[], ahora: string): Promise<Aviso[]> {
    const pasados = planes.filter(({ fecha, inicio }) => aMomento(fecha, inicio) < ahora);
    if (!pasados.length) return [];
    const filas = (await db.query(
      `SELECT DISTINCT x.fecha::text
         FROM jsonb_to_recordset($1::jsonb) AS x(fecha date, desde timestamp, hasta timestamp, tutor bigint)
         JOIN servicios_educativos.clase_por_hora c ON c.id_tutor = x.tutor AND c.hora_llegada < x.hasta
          AND COALESCE(c.hora_salida, c.hora_llegada + interval '1 minute') > x.desde AND c.hora_llegada >= x.fecha
        WHERE c.estado_operativo <> 'ANULADA' AND LOWER(COALESCE(c.estado_registro, 'activo')) = 'activo'
          AND NOT EXISTS (SELECT 1 FROM servicios_educativos.cita ci WHERE ci.id_clase = c.id_clase)`,
      [
        JSON.stringify(
          pasados.map((plan) => ({
            fecha: plan.fecha,
            desde: aMomento(plan.fecha, plan.inicio),
            hasta: aMomento(plan.fecha, plan.fin),
            tutor: plan.idTutor,
          })),
        ),
      ],
    )) as Array<{ fecha: string }>;
    return filas.map(({ fecha }) => ({
      fecha,
      tipo: 'POSIBLE_DUPLICADA',
      mensaje: 'El tutor ya tiene una clase registrada con el parte a esa hora: revisa que no sea la misma',
    }));
  }
}
