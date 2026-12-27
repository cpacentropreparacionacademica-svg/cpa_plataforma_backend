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

/**
 * A quién toca llamar hoy, de los que deben: llegó el día que prometió y no pagó, llegó el día de volver
 * a llamarlo, o debe hace más de 30 días y nadie habló con él en los últimos 7. Al que ya se llamó hoy o se
 * quedó en llamar otro día no le toca todavía. `t` trae `saldo` y `desde`; `u`, la última gestión.
 */
export const LLAMAR = `(t.saldo > 0 AND (u.fecha IS NULL OR u.fecha < ${HOY} OR u.volver_el = ${HOY}) AND COALESCE(u.volver_el, ${HOY}) <= ${HOY}
  AND (COALESCE(NOT v.cumplida AND v.fecha <= ${HOY}, false) OR u.volver_el IS NOT NULL
    OR (${HOY} - t.desde > 30 AND COALESCE(u.fecha < ${HOY} - 7, true))))`;

/** La última gestión de cada alumno (`u`) y la promesa que vale (`v`). */
export const SEGUIMIENTO = `LEFT JOIN LATERAL (SELECT g.fecha, g.volver_el, json_build_object(${GESTION}) AS gestion
      FROM contabilidad.gestion_cobranza g JOIN persona.persona quien ON quien.id_persona = g.id_usuario_creador
     WHERE g.id_estudiante = t.id_estudiante ORDER BY g.id_gestion DESC LIMIT 1) u ON true
  LEFT JOIN contabilidad.v_promesa_de_pago v ON v.id_estudiante = t.id_estudiante`;
