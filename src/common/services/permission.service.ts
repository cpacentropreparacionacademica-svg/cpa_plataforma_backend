import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

/**
 * Permisos que solo valen a través de un rol de dirección (o de un superusuario). Aunque
 * alguien los agregue a otro rol o se los dé directamente a una persona, no surten efecto.
 */
export const SOLO_DIRECCION = ['CONTABILIDAD.PERIODO.REABRIR', 'CONTAB.CIERRE_PERIODO.REVERTIR'];
export const ROLES_DIRECCION = ['SUPER_ADMIN', 'ADMIN_GENERAL'];

@Injectable()
export class PermissionService {
  constructor(private readonly dataSource: DataSource) {}

  async hasPermission(idPersona: string, permissionCode: string): Promise<boolean> {
    if (!idPersona || !permissionCode) return false;

    const superUserRows = await this.dataSource.query(
      `SELECT es_super_usuario FROM persona.persona_usuario
       WHERE id_persona = $1 AND LOWER(COALESCE(estado_registro, 'activo')) = 'activo'
       LIMIT 1`,
      [idPersona],
    ) as Array<{ es_super_usuario: boolean }>;

    // Sin usuario activo no hay permisos, aunque sus roles sigan asignados.
    if (!superUserRows[0]) return false;
    if (superUserRows[0].es_super_usuario) return true;

    const rows = await this.dataSource.query(
      `WITH direct_denied AS (
          SELECT up.id_permiso
          FROM seguridad.usuario_permiso up
          INNER JOIN seguridad.permiso p ON p.id_permiso = up.id_permiso
          WHERE up.id_persona = $1 AND p.codigo = $2 AND up.permitido = false
        ), direct_allowed AS (
          SELECT p.id_permiso
          FROM seguridad.usuario_permiso up
          INNER JOIN seguridad.permiso p ON p.id_permiso = up.id_permiso
          WHERE up.id_persona = $1 AND p.codigo = $2 AND up.permitido = true
            AND p.codigo::text <> ALL($3::text[])
            AND COALESCE(p.estado_registro, 'Activo') IN ('Activo', 'ACTIVO', 'activo')
        ), role_allowed AS (
          SELECT p.id_permiso
          FROM seguridad.usuario_rol ur
          INNER JOIN seguridad.rol r ON r.id_rol = ur.id_rol
          INNER JOIN seguridad.rol_permiso rp ON rp.id_rol = r.id_rol
          INNER JOIN seguridad.permiso p ON p.id_permiso = rp.id_permiso
          WHERE ur.id_persona = $1 AND p.codigo = $2
            AND (p.codigo::text <> ALL($3::text[]) OR r.codigo::text = ANY($4::text[]))
            AND COALESCE(ur.estado_registro, 'Activo') IN ('Activo', 'ACTIVO', 'activo')
            AND COALESCE(r.estado_registro, 'Activo') IN ('Activo', 'ACTIVO', 'activo')
            AND COALESCE(p.estado_registro, 'Activo') IN ('Activo', 'ACTIVO', 'activo')
        )
        SELECT 1
        FROM (
          SELECT * FROM direct_allowed
          UNION
          SELECT * FROM role_allowed
        ) allowed
        WHERE NOT EXISTS (SELECT 1 FROM direct_denied)
        LIMIT 1`,
      [idPersona, permissionCode, SOLO_DIRECCION, ROLES_DIRECCION],
    ) as Array<Record<string, unknown>>;

    return rows.length > 0;
  }
}
