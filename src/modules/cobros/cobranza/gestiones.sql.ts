import { AHORA } from '../../agenda/servicios/citas.lectura';
import { instante, nombreDe } from '../cobros.comun';

const HOY = `${AHORA}::date`;

/** Una gestión como se muestra. `g` es la fila y `quien`, la persona que la anotó. */
export const GESTION = `'id', g.id_gestion::text, 'fecha', g.fecha::text, 'medio', g.medio, 'resultado', g.resultado,
  'promesa_fecha', g.promesa_fecha::text, 'promesa_importe', g.promesa_importe::text, 'volver_el', g.volver_el::text, 'nota', g.nota,
  'quien', ${nombreDe('quien')}, 'registrada_en', ${instante('g.fecha_registro')}`;

/** Hasta el día prometido está vigente; vence al día siguiente. */
export const PROMESA = (
  v: string,
) => `CASE WHEN ${v}.id_gestion IS NOT NULL THEN json_build_object('fecha', ${v}.fecha::text,
  'importe', ${v}.importe::text, 'pagado', ${v}.pagado::numeric(12,2)::text,
  'estado', CASE WHEN ${v}.cumplida THEN 'CUMPLIDA' WHEN ${v}.fecha < ${HOY} THEN 'VENCIDA' ELSE 'VIGENTE' END) END`;

/** El mismo día en que vence una promesa, con tiempo para que pague y para llamarlo antes de cerrar. */
const DESDE_LAS = `time '16:00'`;

/**
 * Una promesa por la que ya toca llamar: llegó su hora y no la cumplió. La usan el aviso y «para llamar
 * hoy», así el alumno está en la lista desde que sale el aviso. Lo que se habló antes de esa hora no la
 * atiende; después sí, hasta mañana o hasta el día en que quedaron. `v` es la promesa y `u`, la última gestión.
 */
export const PROMESA_POR_ATENDER = `COALESCE(NOT v.cumplida AND v.debe > 0 AND ${AHORA} >= v.fecha + ${DESDE_LAS}
  AND NOT (u.momento >= v.fecha + ${DESDE_LAS} AND (u.fecha = ${HOY} OR COALESCE(u.volver_el, ${HOY}) > ${HOY})), false)`;

/**
 * A quién toca llamar hoy, de los que deben: tiene una promesa por atender, llegó el día de volver a
 * llamarlo, o debe hace más de 30 días y nadie habló con él en los últimos 7. Por lo segundo y lo tercero,
 * al que ya se llamó hoy o se quedó en llamar otro día no le toca todavía. `t` trae `saldo` y `desde`.
 */
export const LLAMAR = `(${PROMESA_POR_ATENDER}
  OR (t.saldo > 0 AND (u.fecha IS NULL OR u.fecha < ${HOY} OR u.volver_el = ${HOY}) AND COALESCE(u.volver_el, ${HOY}) <= ${HOY}
    AND (u.volver_el IS NOT NULL OR (${HOY} - t.desde > 30 AND COALESCE(u.fecha < ${HOY} - 7, true)))))`;

/** La última gestión de un alumno (`u`). */
export const ULTIMA_GESTION = (alumno: string) => `LEFT JOIN LATERAL (
    SELECT g.fecha, g.volver_el, g.fecha_registro AT TIME ZONE 'America/La_Paz' AS momento, json_build_object(${GESTION}) AS gestion
      FROM contabilidad.gestion_cobranza g JOIN persona.persona quien ON quien.id_persona = g.id_usuario_creador
     WHERE g.id_estudiante = ${alumno} ORDER BY g.id_gestion DESC LIMIT 1) u ON true`;

/** Con ella, la promesa que vale (`v`). */
export const SEGUIMIENTO = `${ULTIMA_GESTION('t.id_estudiante')}
  LEFT JOIN contabilidad.v_promesa_de_pago v ON v.id_estudiante = t.id_estudiante`;
