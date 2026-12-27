import { Injectable } from '@nestjs/common';
import { conflicto } from '../agenda.errores';
import { aMinutos } from '../dominio/fechas';
import type { Plan } from '../dominio/tipos';
import { AvisosService } from '../servicios/avisos.service';
import { OcupacionService } from '../servicios/ocupacion.service';
import type { Db, SesionAgenda } from '../servicios/sesion-agenda.service';
import type { SesionNueva } from './sesiones.repository';

export interface RevisionDeCurso {
  choques: Array<{ fecha: string; tipo: string; mensaje: string }>;
  avisos: Array<{ fecha: string; tipo: string; mensaje: string }>;
}

const SIN_NADIE = '0';
const planDe = ({ fecha, desde, hasta, idTutor, idAula, modalidad }: SesionNueva): Plan => ({
  ...{ fecha, inicio: aMinutos(desde), fin: aMinutos(hasta) },
  ...{ idTutor: idTutor ?? SIN_NADIE, idAula: modalidad === 'Online' ? SIN_NADIE : (idAula ?? SIN_NADIE) },
  ...{ idMateria: SIN_NADIE, alumnos: [] },
});

/** Dos clases del mismo curso a la vez, aunque no tengan tutor ni aula. */
const entreSi = (sesiones: SesionNueva[], quietas: SesionNueva[]) =>
  sesiones.flatMap((una, i) => {
    const otra = [...quietas, ...sesiones.slice(0, i)].find(
      ({ fecha, desde, hasta }) => fecha === una.fecha && desde < una.hasta && hasta > una.desde,
    );
    if (!otra) return [];
    const mensaje = `Este curso ya tiene otra clase de ${otra.desde} a ${otra.hasta}`;
    return [{ fecha: una.fecha, tipo: 'CURSO', mensaje }];
  });

/** Dónde quedan las clases de un curso: qué lo impide y qué conviene saber. */
@Injectable()
export class ChoquesDeCursoService {
  constructor(
    private readonly ocupacion: OcupacionService,
    private readonly avisos: AvisosService,
  ) {}

  /** `dejan`: las que se mueven o cancelan, y no estorban. `quietas`: las demás del curso. */
  async revisar(
    db: Db,
    sesion: SesionAgenda,
    ahora: string,
    idCurso: string,
    sesiones: SesionNueva[],
    dejan: string[],
    quietas: SesionNueva[],
  ): Promise<RevisionDeCurso> {
    if (!sesiones.length) return { choques: [], avisos: [] };
    const planes = sesiones.map(planDe);
    const { choques: ocupados } = await this.ocupacion.revisar(db, sesion, planes, {
      ...{ ahora, permitePasado: false, ignorar: [], ignorarCursos: dejan, cierre: '23:59' },
    });
    const avisos = (await this.avisos.de(db, planes, ahora)).filter(
      ({ tipo }) => tipo === 'FERIADO' || tipo === 'FUERA_DE_DISPONIBILIDAD',
    );
    const choques = [
      ...ocupados,
      ...entreSi(sesiones, quietas).filter(({ fecha }) => !ocupados.some((otro) => otro.fecha === fecha)),
    ].sort((a, b) => a.fecha.localeCompare(b.fecha));
    return { choques, avisos: [...avisos, ...(await this.alumnosOcupados(db, idCurso, sesiones))] };
  }

  exigir({ choques }: RevisionDeCurso): void {
    if (choques.length) throw conflicto('CHOQUE_DE_AGENDA', `${choques[0].mensaje}.`, { choques });
  }

  /** La otra clase de un alumno no frena la de todo el grupo: se avisa, sin decir quién. */
  private async alumnosOcupados(db: Db, idCurso: string, sesiones: SesionNueva[]) {
    const filas = (await db.query(
      `SELECT n.fecha::text, COUNT(DISTINCT i.id_estudiante)::int AS cuantos
         FROM unnest($2::date[], $3::time[], $4::time[]) AS n(fecha, desde, hasta)
         JOIN servicios_educativos.inscripcion_curso i ON i.id_curso_version = $1 AND i.estado = 'ACTIVA'
          AND LOWER(COALESCE(i.estado_registro, 'activo')) = 'activo'
        WHERE EXISTS (SELECT 1 FROM servicios_educativos.agenda_ocupacion o
                       WHERE o.tipo = 'ALUMNO' AND o.id_recurso = i.id_estudiante
                         AND o.periodo && tsrange(n.fecha + n.desde, n.fecha + n.hasta))
           OR EXISTS (SELECT 1 FROM servicios_educativos.inscripcion_curso otra
                        JOIN servicios_educativos.clase_curso cc ON cc.id_curso_version = otra.id_curso_version
                       WHERE otra.id_estudiante = i.id_estudiante AND otra.id_curso_version <> $1 AND otra.estado = 'ACTIVA'
                         AND LOWER(COALESCE(otra.estado_registro, 'activo')) = 'activo' AND cc.estado_registro IS NOT FALSE
                         AND cc.estado NOT IN ('Cancelada', 'Reprogramada') AND cc.fecha = n.fecha
                         AND cc.hora_inicio_real < n.hasta AND cc.hora_fin_real > n.desde)
        GROUP BY 1 ORDER BY 1`,
      [
        idCurso,
        sesiones.map(({ fecha }) => fecha),
        sesiones.map(({ desde }) => desde),
        sesiones.map(({ hasta }) => hasta),
      ],
    )) as Array<{ fecha: string; cuantos: number }>;
    return filas.map(({ fecha, cuantos }) => ({
      fecha,
      tipo: 'ALUMNO_OCUPADO',
      mensaje:
        cuantos === 1 ? 'Un alumno tiene otra clase a esa hora' : `${cuantos} alumnos tienen otra clase a esa hora`,
    }));
  }
}
