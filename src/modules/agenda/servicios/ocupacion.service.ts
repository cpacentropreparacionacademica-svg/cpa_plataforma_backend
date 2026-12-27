import { Injectable } from '@nestjs/common';
import { conflicto } from '../agenda.errores';
import { Alternativas, buscarAlternativas, buscarChoques } from '../dominio/choques';
import { aHora, aMinutos, aMomento, sumarDias } from '../dominio/fechas';
import type { Choque, Ocupado, Plan, TipoRecurso } from '../dominio/tipos';
import type { Db, SesionAgenda } from './sesion-agenda.service';

export interface Contexto {
  ahora: string;
  /** Coordinación registrando UNA clase que ya pasó. */
  permitePasado: boolean;
  /** Citas que no cuentan como ocupadas: las que se están moviendo. */
  ignorar: string[];
  /** Lo mismo con las clases de curso. */
  ignorarCursos?: string[];
  cierre: string;
}

export interface ChoqueVista {
  fecha: string;
  tipo: string;
  mensaje: string;
  hora_inicio: string;
  hora_fin: string;
  recurso: { tipo: TipoRecurso; id: string } | null;
}

export interface Revision {
  choques: ChoqueVista[];
  alternativas: Alternativas;
}

const SIN_ALTERNATIVAS: Alternativas = { id_aula: null, hora_inicio: null };
const llave = (tipo: TipoRecurso, id: string) => `${tipo}/${id}`;

@Injectable()
export class OcupacionService {
  /**
   * Todos los choques de unas clases y cómo resolverlos. Con el turno de la agenda tomado, la
   * respuesta sigue siendo cierta al guardar; la restricción de la base es la última barrera.
   */
  async revisar(db: Db, sesion: SesionAgenda, planes: Plan[], contexto: Contexto): Promise<Revision> {
    const ocupados = await this.ocupados(db, planes, contexto);
    const pasado = (plan: Plan) => !contexto.permitePasado && aMomento(plan.fecha, plan.inicio) < contexto.ahora;
    const choques: Choque[] = [
      ...planes.filter(pasado).map(({ fecha, inicio, fin }): Choque => ({ fecha, inicio, fin, tipo: 'PASADO' })),
      ...buscarChoques(planes, ocupados),
    ].sort((a, b) => a.fecha.localeCompare(b.fecha));
    if (!choques.length) return { choques: [], alternativas: SIN_ALTERNATIVAS };

    const aulas = (await db.query(
      `SELECT id_espacio::text AS id FROM infraestructura.espacio
        WHERE tipo = 'AULA' AND LOWER(COALESCE(estado_registro, 'activo')) = 'activo' ORDER BY nombre, id_espacio`,
    )) as Array<{ id: string }>;
    return {
      choques: await this.redactar(db, sesion, choques),
      alternativas: buscarAlternativas(planes, ocupados, {
        aulas: aulas.map(({ id }) => id),
        cierre: aMinutos(contexto.cierre),
        sePuede: (plan) => !pasado(plan),
      }),
    };
  }

  async exigirLibre(db: Db, sesion: SesionAgenda, planes: Plan[], contexto: Contexto): Promise<void> {
    if (!planes.length) return;
    const { choques, alternativas } = await this.revisar(db, sesion, planes, contexto);
    if (choques.length) throw conflicto('CHOQUE_DE_AGENDA', `${choques[0].mensaje}.`, { choques, alternativas });
  }

  private async ocupados(db: Db, planes: Plan[], { ignorar, ignorarCursos = [] }: Contexto): Promise<Ocupado[]> {
    const fechas = [...new Set(planes.map(({ fecha }) => fecha))].sort();
    const tutores = [...new Set(planes.map(({ idTutor }) => idTutor))];
    const alumnos = [...new Set(planes.flatMap((plan) => plan.alumnos))];
    // Las aulas van todas: con ellas se busca la alternativa.
    const filas = (await db.query(
      `SELECT tipo, id_recurso::text AS "idRecurso", to_char(lower(periodo), 'YYYY-MM-DD') AS fecha,
              floor(EXTRACT(EPOCH FROM lower(periodo)::time) / 60)::int AS inicio,
              ceil(EXTRACT(EPOCH FROM upper(periodo) - lower(periodo)::date) / 60)::int AS fin, false AS bloqueo
         FROM (SELECT tipo, id_recurso, periodo FROM servicios_educativos.agenda_ocupacion
                WHERE lower(periodo)::date = ANY ($1::date[]) AND NOT (origen = 'CITA' AND id_origen = ANY ($4::bigint[]))
                  AND NOT (origen = 'CURSO' AND id_origen = ANY ($5::bigint[]))
               UNION ALL
               SELECT x.tipo, x.id_recurso, x.periodo FROM unnest($1::date[]) d
                CROSS JOIN LATERAL servicios_educativos.fn_ocupacion_externa(d, d + interval '1 day') x) o
        WHERE (tipo = 'AULA' OR (tipo = 'TUTOR' AND id_recurso = ANY ($2::bigint[]))
               OR (tipo = 'ALUMNO' AND id_recurso = ANY ($3::bigint[])))`,
      [fechas, tutores, alumnos, ignorar, ignorarCursos],
    )) as Ocupado[];
    const bloqueos = (await db.query(
      `SELECT CASE WHEN id_tutor IS NULL THEN 'AULA' ELSE 'TUTOR' END AS tipo, COALESCE(id_tutor, id_aula)::text AS id,
              to_char(inicio, 'YYYY-MM-DD"T"HH24:MI') AS desde, to_char(fin, 'YYYY-MM-DD"T"HH24:MI') AS hasta
         FROM servicios_educativos.bloqueo_agenda
        WHERE LOWER(estado_registro) = 'activo' AND tsrange(inicio, fin) && tsrange($1::date, $2::date)
          AND (id_tutor IS NULL OR id_tutor = ANY ($3::bigint[]))`,
      [fechas[0], sumarDias(fechas[fechas.length - 1], 1), tutores],
    )) as Array<{ tipo: TipoRecurso; id: string; desde: string; hasta: string }>;
    for (const { tipo, id, desde, hasta } of bloqueos) {
      for (const fecha of fechas) {
        if (fecha < desde.slice(0, 10) || fecha > hasta.slice(0, 10)) continue;
        const inicio = fecha === desde.slice(0, 10) ? aMinutos(desde.slice(11)) : 0;
        const fin = fecha === hasta.slice(0, 10) ? aMinutos(hasta.slice(11)) : 24 * 60;
        if (fin > inicio) filas.push({ tipo, idRecurso: id, fecha, inicio, fin, bloqueo: true });
      }
    }
    return filas;
  }

  /** Dice qué está ocupado y a qué hora; nunca con quién. */
  private async redactar(db: Db, sesion: SesionAgenda, choques: Choque[]): Promise<ChoqueVista[]> {
    const de = (tipo: TipoRecurso) => [
      ...new Set(choques.flatMap(({ recurso }) => (recurso?.tipo === tipo ? [recurso.id] : []))),
    ];
    const nombres = new Map(
      (
        (await db.query(
          `SELECT 'AULA/' || id_espacio AS llave, nombre FROM infraestructura.espacio WHERE id_espacio = ANY ($1::bigint[])
           UNION ALL SELECT 'TUTOR/' || t.id_tutor, CONCAT_WS(' ', p.nombres, p.apellidos)
             FROM persona.persona_tutor t JOIN persona.persona p USING (id_persona) WHERE t.id_tutor = ANY ($2::bigint[])
           UNION ALL SELECT 'ALUMNO/' || id_persona, CONCAT_WS(' ', nombres, apellidos)
             FROM persona.persona WHERE id_persona = ANY ($3::bigint[])`,
          [de('AULA'), de('TUTOR'), de('ALUMNO')],
        )) as Array<{ llave: string; nombre: string }>
      ).map(({ llave: clave, nombre }) => [clave, nombre]),
    );
    return choques.map(({ fecha, tipo, recurso, inicio, fin }) => {
      const horas = `de ${aHora(inicio)} a ${aHora(Math.min(fin, 24 * 60 - 1))}`;
      const soyYo = sesion.soloLoMio && recurso?.tipo === 'TUTOR';
      const quien = recurso ? (nombres.get(llave(recurso.tipo, recurso.id)) ?? 'El recurso') : '';
      const mensaje = {
        PASADO: 'Esa hora ya pasó',
        BLOQUEO: soyYo ? `Tienes bloqueado ${horas}` : `${quien} tiene bloqueado ${horas}`,
        AULA: `${quien} está ocupada ${horas}`,
        TUTOR: soyYo ? `Ya tienes otra clase ${horas}` : `${quien} ya tiene otra clase ${horas}`,
        ALUMNO: `${quien} ya tiene otra clase ${horas}`,
      }[tipo];
      return {
        fecha,
        tipo,
        mensaje,
        hora_inicio: aHora(inicio),
        hora_fin: aHora(Math.min(fin, 24 * 60 - 1)),
        recurso: recurso ?? null,
      };
    });
  }
}
