import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ResourceConfig } from '../../modules/resource-registry';

type Values = Record<string, unknown>;

interface Grant {
  roleIds?: unknown[];
  roleCodes?: string[];
  permissionIds?: unknown[];
}

/**
 * Nadie entrega más acceso del que tiene.
 *
 * Tener permiso para administrar usuarios, roles o permisos dice QUÉ pantalla se puede
 * usar; esta regla limita HASTA DÓNDE: la marca de superusuario y las cuentas que la
 * tienen son solo de otro superusuario, y un rol o permiso solo lo asigna quien ya posee
 * todo lo que ese rol o permiso concede.
 */
@Injectable()
export class GrantPolicyService {
  constructor(private readonly dataSource: DataSource) {}

  /** Alta de usuario con marca de superusuario o con roles iniciales. */
  async assertCanCreateUser(actorId: string | undefined, superUser: unknown, roleCodes: string[]): Promise<void> {
    if (!actorId || (await this.isSuperUser(actorId))) return;
    if (!isExplicitlyFalse(superUser)) this.denySuperUser();
    if (roleCodes.length) await this.assertOwnsAll(actorId, { roleCodes });
  }

  /** Alta, edición, lote o importación por el CRUD genérico. */
  async assertCanWrite(
    actorId: string | undefined,
    resource: ResourceConfig,
    payload: Values,
    ids: Values,
  ): Promise<void> {
    const table = `${resource.schema}.${resource.tableName}`;
    if (!actorId || !GOVERNED_TABLES.has(table) || (await this.isSuperUser(actorId))) return;
    const field = (name: string): unknown => assertPlainIdentifier(ids[name] ?? payload[name]);

    switch (table) {
      case 'persona.persona_usuario':
        if (!isExplicitlyFalse(payload.es_super_usuario)) this.denySuperUser();
        if (await this.isSuperUser(field('id_persona'))) {
          throw new ForbiddenException('Solo un superusuario puede modificar la cuenta de otro superusuario.');
        }
        return;
      case 'seguridad.usuario_rol':
        return this.assertOwnsAll(actorId, { roleIds: [field('id_rol')] });
      case 'seguridad.rol':
        // Editar un rol incluye reactivarlo; crearlo vacío no concede nada.
        return ids.id_rol === undefined ? undefined : this.assertOwnsAll(actorId, { roleIds: [field('id_rol')] });
      case 'seguridad.rol_permiso':
      case 'seguridad.usuario_permiso':
        return this.assertOwnsAll(actorId, { permissionIds: [field('id_permiso')] });
      default:
        // seguridad.permiso: cambiar el código de un permiso propio lo convierte en otro.
        if (ids.id_permiso !== undefined && payload.codigo !== undefined) {
          await this.assertSamePermissionCode(field('id_permiso'), payload.codigo);
        }
    }
  }

  private async isSuperUser(idPersona: unknown): Promise<boolean> {
    if (!isIdentifier(idPersona)) return false;
    const rows = (await this.dataSource.query(
      'SELECT 1 FROM persona.persona_usuario WHERE id_persona = $1 AND es_super_usuario',
      [idPersona],
    )) as unknown[];
    return rows.length > 0;
  }

  private async assertSamePermissionCode(idPermiso: unknown, code: unknown): Promise<void> {
    if (!isIdentifier(idPermiso)) return;
    const rows = (await this.dataSource.query('SELECT codigo FROM seguridad.permiso WHERE id_permiso = $1', [
      idPermiso,
    ])) as Array<{ codigo: string }>;
    if (rows[0] && rows[0].codigo !== code) {
      throw new ForbiddenException('Solo un superusuario puede cambiar el código de un permiso.');
    }
  }

  private async assertOwnsAll(actorId: string, grant: Grant): Promise<void> {
    const rows = (await this.dataSource.query(MISSING_PERMISSION_SQL, [
      actorId,
      (grant.roleIds ?? []).filter(isIdentifier).map(String),
      grant.roleCodes ?? [],
      (grant.permissionIds ?? []).filter(isIdentifier).map(String),
    ])) as unknown[];
    if (rows.length > 0) throw new ForbiddenException('No puedes asignar un acceso que tú no tienes.');
  }

  private denySuperUser(): never {
    throw new ForbiddenException('Solo un superusuario puede otorgar la marca de superusuario.');
  }
}

const GOVERNED_TABLES = new Set([
  'persona.persona_usuario',
  'seguridad.usuario_rol',
  'seguridad.rol',
  'seguridad.rol_permiso',
  'seguridad.usuario_permiso',
  'seguridad.permiso',
]);

/** Primer permiso de lo que se quiere otorgar que el actor no tiene en vigor. */
const MISSING_PERMISSION_SQL = `
  WITH otorgado AS (
    SELECT rp.id_permiso
      FROM seguridad.rol_permiso rp
      JOIN seguridad.rol r ON r.id_rol = rp.id_rol
     WHERE r.id_rol = ANY($2::bigint[]) OR r.codigo = ANY($3::text[])
    UNION
    SELECT unnest($4::bigint[])
  ), propio AS (
    SELECT up.id_permiso FROM seguridad.usuario_permiso up WHERE up.id_persona = $1 AND up.permitido
    UNION
    SELECT rp.id_permiso
      FROM seguridad.usuario_rol ur
      JOIN seguridad.rol r ON r.id_rol = ur.id_rol
      JOIN seguridad.rol_permiso rp ON rp.id_rol = r.id_rol
     WHERE ur.id_persona = $1
       AND LOWER(COALESCE(ur.estado_registro, 'activo')) = 'activo'
       AND LOWER(COALESCE(r.estado_registro, 'activo')) = 'activo'
  )
  SELECT 1
    FROM otorgado o
    JOIN seguridad.permiso p ON p.id_permiso = o.id_permiso
   WHERE NOT EXISTS (SELECT 1 FROM propio WHERE propio.id_permiso = o.id_permiso)
      OR EXISTS (SELECT 1 FROM seguridad.usuario_permiso n
                  WHERE n.id_persona = $1 AND n.id_permiso = o.id_permiso AND NOT n.permitido)
   LIMIT 1`;

/** PostgreSQL acepta muchas formas de «verdadero» ('t', 'yes', 'on'...): solo pasa lo que es falso. */
function isExplicitlyFalse(value: unknown): boolean {
  return ['', 'false', '0'].includes(
    String(value ?? '')
      .trim()
      .toLowerCase(),
  );
}

/**
 * PostgreSQL lee un mismo número escrito de muchas formas. Lo que esta regla no sepa
 * reconocer no se puede comprobar, así que se rechaza. Si falta, lo reclama la escritura.
 */
function assertPlainIdentifier(value: unknown): unknown {
  if (value === undefined || value === null || value === '' || isIdentifier(value)) return value;
  throw new BadRequestException('El identificador debe ser un número entero sin signos ni prefijos.');
}

function isIdentifier(value: unknown): value is string | number {
  return /^\d{1,19}$/.test(String(value ?? '').trim());
}
