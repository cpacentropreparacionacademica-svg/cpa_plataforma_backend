import { Db, nombreDe } from '../cobros.comun';

/** Con quién se habla de la deuda: primero, quien tiene teléfono. */
export const RESPONSABLE = (
  alumno: string,
) => `(SELECT json_build_object('nombre', ${nombreDe('r')}, 'telefono', NULLIF(btrim(r.telefono), ''))
    FROM persona.estudiante_padre e JOIN persona.persona_padre f USING (id_padre) JOIN persona.persona r ON r.id_persona = f.id_persona
   WHERE e.id_estudiante = ${alumno} AND lower(COALESCE(e.estado_registro, 'activo')) = 'activo'
   ORDER BY NULLIF(btrim(r.telefono), '') IS NULL, e.id_asociacion LIMIT 1)`;

export async function responsableDe(db: Db, idEstudiante: string): Promise<unknown> {
  const [fila] = (await db.query(`SELECT ${RESPONSABLE('$1::bigint')} AS responsable`, [idEstudiante])) as Array<{
    responsable: unknown;
  }>;
  return fila.responsable;
}
