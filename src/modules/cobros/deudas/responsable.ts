import { nombreDe } from '../cobros.comun';

export type Responsable = { nombre: string; telefono: string | null } | null;

/** Con quién se habla de la deuda: primero, quien tiene teléfono. */
export const RESPONSABLE = (
  alumno: string,
) => `(SELECT json_build_object('nombre', ${nombreDe('r')}, 'telefono', NULLIF(btrim(r.telefono), ''))
    FROM persona.estudiante_padre ep JOIN persona.persona_padre f USING (id_padre) JOIN persona.persona r ON r.id_persona = f.id_persona
   WHERE ep.id_estudiante = ${alumno} AND lower(COALESCE(ep.estado_registro, 'activo')) = 'activo'
   ORDER BY NULLIF(btrim(r.telefono), '') IS NULL, ep.id_asociacion LIMIT 1)`;
