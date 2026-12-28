import type { Db } from '../servicios/sesion-agenda.service';
import { AHORA } from '../servicios/citas.lectura';
import type { Lado } from '../servicios/avisos-tutor.service';

/** Una clase de curso con lo que hace falta para cambiarla. */
export interface SesionFila {
  id: string;
  idCurso: string;
  version: number;
  fecha: string;
  /** El día que le tocaba, si se movió sola. */
  fechaRegla: string | null;
  desde: string;
  hasta: string;
  idTutor: string | null;
  idAula: string | null;
  modalidad: string;
  estado: string;
  viva: boolean;
  empezo: boolean;
  /** Tiene asistencia anotada. */
  anotada: boolean;
  /** Ya está en un pago al tutor. */
  pagada: boolean;
}

const ANOTADA = (clase: string) => `EXISTS (SELECT 1 FROM servicios_educativos.asistencia_clase_curso s
  WHERE s.id_clase_curso = ${clase}.id_clase_curso AND s.estado_registro IS NOT FALSE)`;
export const PAGADA = (clase: string) => `(EXISTS (SELECT 1 FROM contabilidad.pago_tutor_detalle d
  WHERE d.vigente AND d.id_clase_curso = ${clase}.id_clase_curso)
  OR EXISTS (SELECT 1 FROM contabilidad.clase_curso_pagada_aparte x WHERE x.id_clase_curso = ${clase}.id_clase_curso AND x.quitada_en IS NULL))`;
const EMPEZO = (clase: string) => `${clase}.fecha + ${clase}.hora_inicio_real <= (SELECT ${AHORA})`;

/** Por venir, sin asistencia y sin pagar: lo único que cambia al mover, cancelar o repetir de otra forma. */
export const SE_CAMBIA = (clase: string) => `(${clase}.estado = 'Programada' AND NOT ${EMPEZO(clase)}
  AND NOT ${ANOTADA(clase)} AND NOT ${PAGADA(clase)})`;
/** Una que ya empezó o pasó también se cancela, si nadie anotó que se dio: el tutor no llegó. */
export const SE_CANCELA = (clase: string) => `(${clase}.estado IN ('Programada', 'En curso')
  AND NOT ${ANOTADA(clase)} AND NOT ${PAGADA(clase)})`;
export const VIVA = (clase: string) => `(${clase}.estado NOT IN ('Cancelada', 'Reprogramada'))`;

export const seCambia = ({ estado, empezo, anotada, pagada }: SesionFila) =>
  estado === 'Programada' && !empezo && !anotada && !pagada;
export const seCancela = ({ estado, anotada, pagada }: SesionFila) =>
  ['Programada', 'En curso'].includes(estado) && !anotada && !pagada;

/** Todas las clases del curso, en orden. Con `bloquear`, nadie anota ni cambia una hasta terminar. */
export async function leerSesiones(db: Db, idCurso: string, bloquear = false): Promise<SesionFila[]> {
  if (bloquear) {
    // Bloquear y leer van aparte: la segunda consulta ya ve la asistencia que se estaba guardando.
    await db.query(
      `SELECT 1 FROM servicios_educativos.clase_curso WHERE id_curso_version = $1 ORDER BY id_clase_curso FOR UPDATE`,
      [idCurso],
    );
  }
  return db.query(
    `SELECT cc.id_clase_curso::text AS id, cc.id_curso_version::text AS "idCurso", COALESCE(cc.version_registro, 1) AS version,
            cc.fecha::text, cc.fecha_regla::text AS "fechaRegla", to_char(cc.hora_inicio_real, 'HH24:MI') AS desde,
            to_char(cc.hora_fin_real, 'HH24:MI') AS hasta, cc.id_tutor::text AS "idTutor", cc.id_aula::text AS "idAula",
            COALESCE(cc.modalidad, 'Presencial') AS modalidad, cc.estado, ${VIVA('cc')} AS viva, ${EMPEZO('cc')} AS empezo,
            ${ANOTADA('cc')} AS anotada, ${PAGADA('cc')} AS pagada
       FROM servicios_educativos.clase_curso cc
      WHERE cc.id_curso_version = $1 AND cc.estado_registro IS NOT FALSE
      ORDER BY cc.fecha, cc.hora_inicio_real, cc.id_clase_curso`,
    [idCurso],
  );
}

/** También de un curso dado de baja: sus clases por dar ocupan el calendario y hay que poder cancelarlas. */
export async function cursoDeSesion(db: Db, id: string): Promise<string | undefined> {
  const [fila] = /^[1-9]\d{0,17}$/.test(id)
    ? ((await db.query(
        `SELECT id_curso_version::text AS id FROM servicios_educativos.clase_curso
          WHERE id_clase_curso = $1 AND estado_registro IS NOT FALSE`,
        [id],
      )) as Array<{ id: string }>)
    : [];
  return fila?.id;
}

const columna = <T>(filas: T[], campo: keyof T) => filas.map((fila) => fila[campo]);

export async function guardarSesiones(db: Db, actor: string, sesiones: SesionFila[]): Promise<void> {
  if (!sesiones.length) return;
  await db.query(
    `UPDATE servicios_educativos.clase_curso cc
        SET fecha = n.fecha, hora_inicio_real = n.desde, hora_fin_real = n.hasta, id_tutor = n.tutor, id_aula = n.aula,
            modalidad = n.modalidad, fecha_regla = n.regla, id_usuario_modificacion = $1
       FROM unnest($2::bigint[], $3::date[], $4::time[], $5::time[], $6::bigint[], $7::bigint[], $8::text[], $9::date[])
         AS n(id, fecha, desde, hasta, tutor, aula, modalidad, regla)
      WHERE cc.id_clase_curso = n.id`,
    [
      ...[
        actor,
        columna(sesiones, 'id'),
        columna(sesiones, 'fecha'),
        columna(sesiones, 'desde'),
        columna(sesiones, 'hasta'),
      ],
      ...[columna(sesiones, 'idTutor'), columna(sesiones, 'idAula'), columna(sesiones, 'modalidad')],
      columna(sesiones, 'fechaRegla'),
    ],
  );
}

/** Lo mismo que `ladoDe`, directo de `clase_curso`. */
export const LADO = `id_clase_curso::text AS id, id_tutor::text AS tutor,
       to_char(fecha + hora_inicio_real, 'YYYY-MM-DD"T"HH24:MI:SS') AS inicio,
       to_char(fecha + hora_fin_real, 'YYYY-MM-DD"T"HH24:MI:SS') AS fin`;

/** Lo que hace falta de una clase para avisarle a su tutor. */
export const ladoDe = ({ id, idTutor, fecha, desde, hasta }: SesionFila) => ({
  ...{ id, tutor: idTutor },
  ...{ inicio: `${fecha}T${desde}`, fin: `${fecha}T${hasta}` },
});

export async function cancelarSesiones(db: Db, actor: string, ids: string[], motivo: string): Promise<void> {
  if (!ids.length) return;
  await db.query(
    `UPDATE servicios_educativos.clase_curso SET estado = 'Cancelada', motivo_cancelacion = $3, id_usuario_modificacion = $1
      WHERE id_clase_curso = ANY ($2::bigint[])`,
    [actor, ids, motivo],
  );
}

export type SesionNueva = Pick<SesionFila, 'fecha' | 'desde' | 'hasta' | 'idTutor' | 'idAula' | 'modalidad'>;

export async function crearSesiones(db: Db, actor: string, idCurso: string, sesiones: SesionNueva[]): Promise<Lado[]> {
  if (!sesiones.length) return [];
  return db.query(
    `INSERT INTO servicios_educativos.clase_curso
       (id_curso_version, id_usuario, fecha, hora_inicio_real, hora_fin_real, id_tutor, id_aula, modalidad)
     SELECT $1, $2, n.* FROM unnest($3::date[], $4::time[], $5::time[], $6::bigint[], $7::bigint[], $8::text[]) AS n
     RETURNING ${LADO}`,
    [
      ...[idCurso, actor, columna(sesiones, 'fecha'), columna(sesiones, 'desde'), columna(sesiones, 'hasta')],
      ...[columna(sesiones, 'idTutor'), columna(sesiones, 'idAula'), columna(sesiones, 'modalidad')],
    ],
  ) as Promise<Lado[]>;
}

/** El porqué, junto al antes y el después que ya anotan los triggers. */
export const anotarMotivo = (db: Db, id: string, detalle: Record<string, unknown>): Promise<unknown> =>
  db.query(
    `SELECT seguridad.fn_auditoria_agregar('MODIFICAR', 'servicios_educativos.clase_curso', $1, NULL, NULL, $2::jsonb)`,
    [id, JSON.stringify(detalle)],
  );
