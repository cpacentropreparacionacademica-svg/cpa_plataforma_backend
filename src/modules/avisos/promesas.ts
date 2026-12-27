import type { DataSource } from 'typeorm';
import { AHORA } from '../agenda/servicios/citas.lectura';
import { PROMESA_POR_ATENDER, ULTIMA_GESTION } from '../cobros/cobranza/gestiones.sql';
import { INSTANTE, TIENE } from './avisos.sql';

/** Solo la última promesa de cada alumno, mientras no la cumpla y siga debiendo. */
const EN_PIE = `SELECT v.id_gestion, v.id_estudiante, v.fecha FROM contabilidad.v_promesa_de_pago v WHERE NOT v.cumplida AND v.debe > 0`;

/**
 * A quién falta avisarle, desde las 16:00 del día en que vence. Los dos permisos: sin ver las deudas no podría abrirlo. Si el servidor
 * estuvo apagado se avisa hasta el día siguiente; después ya se ve en «para llamar hoy».
 */
const POR_AVISAR = `SELECT u.id_persona::text, x.id_gestion::text, x.id_estudiante::text, to_char(x.fecha, 'DD/MM') AS dia, x.fecha = ${AHORA}::date AS hoy
  FROM (SELECT v.id_gestion, v.id_estudiante, v.fecha FROM contabilidad.v_promesa_de_pago v ${ULTIMA_GESTION('v.id_estudiante')} WHERE ${PROMESA_POR_ATENDER}) x CROSS JOIN persona.persona_usuario u
  LEFT JOIN servicios_educativos.aviso_preferencia f ON f.id_persona = u.id_persona
 WHERE ${AHORA} <= x.fecha + 1 + time '20:00' AND ${AHORA}::time BETWEEN '08:00' AND '20:00'
   AND LOWER(COALESCE(u.estado_registro, 'activo')) = 'activo' AND COALESCE(f.pendientes, true) AND u.id_persona <> x.id_estudiante
   AND ${TIENE('CONTABILIDAD.COBRANZA.GESTIONAR')} AND ${TIENE('CONTABILIDAD.DEUDA_ALUMNO.READ')}
   AND NOT EXISTS (SELECT 1 FROM servicios_educativos.aviso_promesa a WHERE a.id_persona = u.id_persona AND a.id_gestion = x.id_gestion)
 ORDER BY x.id_gestion, u.id_persona`;

/** Pagó, prometió otro día o ya no debe: deja de verse y no se envía. No se vuelve a avisar. */
export const RETIRAR_PROMESAS = `
WITH retirados AS (
  UPDATE servicios_educativos.aviso a SET retirado = ${INSTANTE} FROM servicios_educativos.aviso_promesa x
   WHERE x.id_aviso = a.id_aviso AND a.retirado IS NULL AND a.creado > ${INSTANTE} - interval '30 days'
     AND x.id_gestion NOT IN (SELECT e.id_gestion FROM (${EN_PIE}) e)
  RETURNING a.id_aviso)
UPDATE servicios_educativos.aviso_envio e SET estado = 'VENCIDO' FROM retirados r WHERE r.id_aviso = e.id_aviso AND e.estado = 'PENDIENTE'`;

/** O se guarda todo o nada: si otro servidor ya lo escribió, la clave de `aviso_promesa` lo rechaza entero. */
const GUARDAR = `
WITH nuevo AS (
  INSERT INTO servicios_educativos.aviso (id_persona, tipo, titulo, texto, enlace, creado, vence)
  VALUES ($1, 'PROMESA_VENCE', $2, $3, $4, ${INSTANTE}, ${INSTANTE} + interval '12 hours') RETURNING id_aviso, id_persona),
de AS (INSERT INTO servicios_educativos.aviso_promesa (id_persona, id_gestion, id_aviso) SELECT id_persona, $5, id_aviso FROM nuevo)
INSERT INTO servicios_educativos.aviso_envio (id_aviso, id_dispositivo, proximo)
SELECT n.id_aviso, d.id_dispositivo, ${INSTANTE} FROM nuevo n JOIN servicios_educativos.aviso_dispositivo d USING (id_persona)`;

export interface PromesaPorAvisar {
  id_persona: string;
  id_gestion: string;
  id_estudiante: string;
  dia: string;
  hoy: boolean;
}

export const promesasPorAvisar = (db: DataSource) => db.query(POR_AVISAR) as Promise<PromesaPorAvisar[]>;

/** Sin nombre ni importe: se lee en una pantalla bloqueada. Quién es se ve al abrirlo. */
export async function guardarPromesa(db: DataSource, promesa: PromesaPorAvisar): Promise<void> {
  const { id_persona, id_gestion, id_estudiante, dia, hoy } = promesa;
  await db.query(GUARDAR, [
    id_persona,
    hoy ? 'Vence una promesa de pago' : 'Promesa de pago sin cumplir',
    // Con la fecha: el aviso se puede leer al día siguiente.
    `${hoy ? `Vence hoy, ${dia},` : `Venció el ${dia}`} y todavía no está cobrada. Ábrela para ver a quién llamar.`,
    `/contabilidad/deudas/${id_estudiante}`,
    id_gestion,
  ]);
}
