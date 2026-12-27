import { HttpStatus } from '@nestjs/common';
import { activo, Fila, Tarea } from '../registro.service';
import { Cuerpo } from './cuerpo';
import { Sesion, Turno } from './sesiones';

const { CONFLICT, UNPROCESSABLE_ENTITY } = HttpStatus;

interface Usa {
  tutor: string | null;
  aula: string | null;
}

/** Cada columna de las sesiones, para insertarlas o compararlas de una vez. */
export const columnas = (sesiones: Sesion[]) => [
  sesiones.map(({ fecha }) => fecha),
  sesiones.map(({ desde }) => desde),
  sesiones.map(({ hasta }) => hasta),
];

/** El tutor y el aula existen, siguen activos y no tienen otra clase —de curso o por hora— a la misma hora. */
export async function exigirLibre({ manager }: Tarea, cuerpo: Cuerpo, sesiones: Sesion[], usa: Usa): Promise<void> {
  const [hay] = (await manager.query(
    `SELECT $1::bigint IS NULL OR EXISTS (SELECT 1 FROM persona.persona_tutor t WHERE t.id_tutor = $1 AND ${activo('t')}) AS tutor,
            $2::bigint IS NULL OR EXISTS (SELECT 1 FROM infraestructura.espacio a
                                           WHERE a.id_espacio = $2 AND a.tipo = 'AULA' AND ${activo('a')}) AS aula`,
    [usa.tutor, usa.aula],
  )) as Fila[];
  if (!hay.tutor) throw noDisponible(cuerpo, 'id_tutor', 'El tutor elegido');
  if (!hay.aula) throw noDisponible(cuerpo, 'id_aula', 'El aula elegida');

  // El turno de la agenda se toma antes de mirar: nadie agenda una cita en medio.
  await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
  const [choque] = (await manager.query(
    `WITH s AS (SELECT * FROM unnest($1::date[], $2::time[], $3::time[]) AS s(fecha, desde, hasta)),
     ocupa AS (
       SELECT s.fecha, cc.hora_inicio_real AS hora, pe.nombre, cc.id_tutor = $4::bigint AS del_tutor
         FROM s
         JOIN servicios_educativos.clase_curso cc
           ON cc.fecha = s.fecha AND cc.hora_inicio_real < s.hasta AND cc.hora_fin_real > s.desde
         JOIN servicios_educativos.curso_version cv USING (id_curso_version)
         JOIN servicios_educativos.producto_educativo pe USING (id_producto_educativo)
        WHERE COALESCE(cc.estado_registro, true) AND cc.estado NOT IN ('Cancelada', 'Reprogramada')
          AND (cc.id_tutor = $4 OR (cc.id_aula = $5::bigint AND cc.modalidad IS DISTINCT FROM 'Online'))
       UNION ALL
       SELECT s.fecha, ch.hora_llegada::time, 'una clase por hora', ch.id_tutor = $4
         FROM s
         JOIN servicios_educativos.clase_por_hora ch ON ch.hora_llegada < s.fecha + s.hasta
          AND COALESCE(ch.hora_salida, ch.hora_llegada + interval '1 minute') > s.fecha + s.desde
        WHERE ch.estado_operativo <> 'ANULADA' AND ${activo('ch')}
          AND (ch.id_tutor = $4 OR (ch.id_aula = $5 AND ch.modalidad <> 'VIRTUAL'))
       UNION ALL
       SELECT s.fecha, lower(o.periodo)::time, 'una clase agendada', o.tipo = 'TUTOR'
         FROM s
         JOIN servicios_educativos.agenda_ocupacion o
           ON o.origen = 'CITA' AND o.periodo && tsrange(s.fecha + s.desde, s.fecha + s.hasta)
        WHERE (o.tipo = 'TUTOR' AND o.id_recurso = $4) OR (o.tipo = 'AULA' AND o.id_recurso = $5)
       UNION ALL
       SELECT s.fecha, GREATEST(b.inicio, s.fecha + s.desde)::time, 'ese horario bloqueado', b.id_tutor IS NOT NULL
         FROM s
         JOIN servicios_educativos.bloqueo_agenda b
           ON ${activo('b')} AND b.inicio < s.fecha + s.hasta AND b.fin > s.fecha + s.desde
        WHERE b.id_tutor = $4 OR b.id_aula = $5
     )
     SELECT to_char(o.fecha, 'DD/MM/YYYY') AS fecha, to_char(o.hora, 'HH24:MI') AS hora, o.nombre,
            COALESCE(o.del_tutor, false) AS del_tutor
       FROM ocupa o ORDER BY o.fecha, o.hora, 4 DESC LIMIT 1`,
    [...columnas(sesiones), usa.tutor, usa.aula],
  )) as Fila[];
  if (!choque) return;
  const quien = choque.del_tutor ? 'El tutor' : 'El aula';
  throw cuerpo.error(
    choque.del_tutor ? 'id_tutor' : 'id_aula',
    `${quien} ya tiene ${choque.nombre} el ${choque.fecha} a las ${choque.hora}. Elige otro horario u otra opción.`,
    'HORARIO_OCUPADO',
    CONFLICT,
  );
}

/** Los feriados no impiden dictar un curso: se avisan, y quien registra decide. */
export async function avisosDeFeriados({ manager }: Tarea, sesiones: Sesion[]): Promise<string[]> {
  const feriados = (await manager.query(
    `SELECT to_char(f.fecha, 'DD/MM/YYYY') AS fecha, f.nombre FROM servicios_educativos.feriado f
      WHERE ${activo('f')} AND f.fecha = ANY ($1::date[]) ORDER BY f.fecha`,
    [columnas(sesiones)[0]],
  )) as Fila[];
  return feriados.map(
    ({ fecha, nombre }) =>
      `El ${fecha} es feriado (${nombre}) y quedó con clase. Si no habrá, cancélala en sus clases.`,
  );
}

/**
 * Dos personas abriendo el mismo grupo: con las mismas fechas, días y horas, el segundo necesita un nombre
 * que los distinga, salvo que cada uno tenga su propio tutor.
 */
export async function exigirGrupoNuevo(
  { manager }: Tarea,
  cuerpo: Cuerpo,
  grupo: { producto: string; inicio: string; fin: string; turnos: Turno[]; tutor: string | null; cadaSemanas: number },
): Promise<void> {
  if (cuerpo.texto('grupo', 100)) return;
  // Los nombres de columna salen de DIAS, no de lo que llegó.
  const horas = grupo.turnos.map(
    ({ dia }, i) => `h.hora_inicio_${dia} = $${2 * i + 6}::time AND h.hora_fin_${dia} = $${2 * i + 7}::time`,
  );
  const iguales = (await manager.query(
    `SELECT 1 FROM servicios_educativos.curso_version cv JOIN servicios_educativos.horarios h USING (id_horario)
      WHERE cv.id_producto_educativo = $1 AND COALESCE(cv.estado_registro, true)
        AND cv.fecha_inicio = $2 AND cv.fecha_fin = $3 AND cv.cada_semanas = $5 AND ${horas.join(' AND ')}
        AND ($4::bigint IS NULL OR EXISTS (
          SELECT 1 FROM servicios_educativos.clase_curso cc
           WHERE cc.id_curso_version = cv.id_curso_version AND (cc.id_tutor IS NULL OR cc.id_tutor = $4)))
      LIMIT 1`,
    [
      grupo.producto,
      grupo.inicio,
      grupo.fin,
      grupo.tutor,
      grupo.cadaSemanas,
      ...grupo.turnos.flatMap(({ desde, hasta }) => [desde, hasta]),
    ],
  )) as unknown[];
  if (!iguales.length) return;
  throw cuerpo.error(
    'grupo',
    'Ya hay un grupo de este curso con las mismas fechas y horas. Si este es otro, ponle un nombre que los distinga.',
    'YA_EXISTE',
    CONFLICT,
  );
}

const noDisponible = (cuerpo: Cuerpo, campo: string, que: string) =>
  cuerpo.error(campo, `${que} ya no está disponible.`, 'REFERENCIA_INEXISTENTE', UNPROCESSABLE_ENTITY);
