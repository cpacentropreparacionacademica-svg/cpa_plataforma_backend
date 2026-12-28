import type { EntityManager } from 'typeorm';
import { AHORA } from '../../agenda/servicios/citas.lectura';
import { conflicto, nombreDe } from '../cobros.comun';
import { VALE } from './reservas.service';

/** Las de ese paquete, desde su alias: ya empezaron, dentro del plazo, y nadie las cerró. */
export const CLASES_SIN_CERRAR = (paquete: string) => `FROM servicios_educativos.cita_estudiante a
       JOIN servicios_educativos.cita c USING (id_cita) JOIN persona.persona_tutor t USING (id_tutor)
       JOIN persona.persona q ON q.id_persona = t.id_persona
       LEFT JOIN servicios_educativos.clase_por_hora k ON k.id_clase = c.id_clase
      WHERE a.id_estudiante = ${paquete}.id_estudiante AND a.estado <> 'RETIRADO' AND c.estado IN ('PROGRAMADA', 'EN_CURSO')
        AND c.estado_registro = 'Activo' AND COALESCE(k.hora_llegada, c.inicio) <= ${AHORA}
        AND ${VALE(paquete, 'COALESCE(k.hora_llegada, c.inicio)::date')}`;

/** Una clase que ya se dio dentro del plazo todavía puede usar las horas del paquete cuando se cierre. */
export async function exigirClasesCerradas(
  manager: EntityManager,
  { id, numero }: { id: string; numero: string },
  noSePuede: string,
): Promise<void> {
  const clases = (await manager.query(
    `SELECT x.* FROM contabilidad.paquete_alumno p CROSS JOIN LATERAL (
       SELECT c.id_cita::text, to_char(c.inicio, 'YYYY-MM-DD') AS fecha, to_char(c.inicio, 'HH24:MI') AS hora, ${nombreDe('q')} AS tutor
         ${CLASES_SIN_CERRAR('p')} ORDER BY c.inicio LIMIT 20) x
      WHERE p.id_paquete_alumno = $1 ORDER BY x.fecha, x.hora`,
    [id],
  )) as Array<{ id_cita: string; fecha: string; hora: string; tutor: string }>;
  if (!clases.length) return;
  const [{ fecha, hora, tutor }] = clases;
  const otras = clases.length > 1 ? ` y ${clases.length - 1} más` : '';
  throw conflicto(
    'CLASE_SIN_CERRAR',
    `${numero} ${noSePuede}: falta cerrar la clase del ${fecha} a las ${hora} con ${tutor}${otras}. Ciérrala o cancélala primero.`,
    { clases },
  );
}
