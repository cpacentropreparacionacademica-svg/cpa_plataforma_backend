import type { EntityManager } from 'typeorm';

import { ROLES_DIRECCION, SOLO_DIRECCION } from './solo-direccion';

type Consultable = Pick<EntityManager, 'query'>;

export interface CuentaDeAcceso {
  tieneUsuario: boolean;
  superUsuario: boolean;
  permisos: ReadonlySet<string>;
  /** Roles en vigor. */
  roles: ReadonlySet<string>;
}

/**
 * Lo que una persona puede hacer hoy: sus roles y permisos directos en vigor, menos lo que
 * tiene negado. No mira si el usuario está activo: reactivar una cuenta devuelve todo esto.
 */
export async function leerCuentaDeAcceso(db: Consultable, idPersona: unknown): Promise<CuentaDeAcceso> {
  const [fila] = (await db.query(
    `SELECT EXISTS (SELECT 1 FROM persona.persona_usuario u WHERE u.id_persona = $1) AS usuario,
            EXISTS (SELECT 1 FROM persona.persona_usuario u WHERE u.id_persona = $1 AND u.es_super_usuario) AS super,
            ARRAY(
              SELECT p.codigo FROM seguridad.permiso p
               WHERE LOWER(COALESCE(p.estado_registro, 'activo')) = 'activo'
                 AND NOT EXISTS (SELECT 1 FROM seguridad.usuario_permiso n
                                  WHERE n.id_persona = $1 AND n.id_permiso = p.id_permiso AND NOT n.permitido)
                 AND (EXISTS (SELECT 1 FROM seguridad.usuario_permiso d
                               WHERE d.id_persona = $1 AND d.id_permiso = p.id_permiso AND d.permitido
                                 AND p.codigo <> ALL ($2::text[]))
                   OR EXISTS (SELECT 1 FROM seguridad.usuario_rol ur
                                JOIN seguridad.rol r ON r.id_rol = ur.id_rol
                                JOIN seguridad.rol_permiso rp ON rp.id_rol = r.id_rol
                               WHERE ur.id_persona = $1 AND rp.id_permiso = p.id_permiso
                                 AND (p.codigo <> ALL ($2::text[]) OR r.codigo = ANY ($3::text[]))
                                 AND LOWER(COALESCE(ur.estado_registro, 'activo')) = 'activo'
                                 AND LOWER(COALESCE(r.estado_registro, 'activo')) = 'activo'))
            ) AS permisos,
            ARRAY(
              SELECT r.codigo::text FROM seguridad.usuario_rol ur JOIN seguridad.rol r ON r.id_rol = ur.id_rol
               WHERE ur.id_persona = $1 AND LOWER(COALESCE(ur.estado_registro, 'activo')) = 'activo'
                 AND LOWER(COALESCE(r.estado_registro, 'activo')) = 'activo'
            ) AS roles`,
    [idPersona, SOLO_DIRECCION, ROLES_DIRECCION],
  )) as Array<{ usuario: boolean; super: boolean; permisos: string[]; roles: string[] }>;
  return {
    tieneUsuario: fila.usuario,
    superUsuario: fila.super,
    permisos: new Set(fila.permisos),
    roles: new Set(fila.roles),
  };
}

/** En una consulta: esa persona ya no entra, o entra sin ese permiso. Otra tiene que terminar lo que dejó. */
export const YA_NO_PUEDE = (persona: string, permiso: string) => `NOT EXISTS (
  SELECT 1 FROM persona.persona_usuario pu
   WHERE pu.id_persona = ${persona} AND lower(COALESCE(pu.estado_registro, 'activo')) = 'activo'
     AND (pu.es_super_usuario OR EXISTS (
       SELECT 1 FROM seguridad.permiso pe
        WHERE pe.codigo = '${permiso}' AND lower(COALESCE(pe.estado_registro, 'activo')) = 'activo'
          AND NOT EXISTS (SELECT 1 FROM seguridad.usuario_permiso n
                           WHERE n.id_persona = pu.id_persona AND n.id_permiso = pe.id_permiso AND NOT n.permitido)
          AND (EXISTS (SELECT 1 FROM seguridad.usuario_permiso d
                        WHERE d.id_persona = pu.id_persona AND d.id_permiso = pe.id_permiso AND d.permitido)
            OR EXISTS (SELECT 1 FROM seguridad.usuario_rol ur JOIN seguridad.rol r USING (id_rol) JOIN seguridad.rol_permiso rp USING (id_rol)
                        WHERE ur.id_persona = pu.id_persona AND rp.id_permiso = pe.id_permiso
                          AND lower(COALESCE(ur.estado_registro, 'activo')) = 'activo'
                          AND lower(COALESCE(r.estado_registro, 'activo')) = 'activo')))))`;
