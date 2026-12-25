import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, EntityManager } from 'typeorm';
import { PasswordHasherService } from '../../common/security/password-hasher.service';
import { ROLES_DIRECCION, SOLO_DIRECCION } from '../../common/permisos/solo-direccion';
import { generateNumericToken, sha256 } from '../../common/utils/crypto.util';

export interface DbUser {
  id_persona: string;
  nombre_usuario: string;
  contrasena_hash: string;
  tipo_usuario?: string | null;
  es_super_usuario: boolean;
  estado_registro?: string | null;
  debe_cambiar_contrasena?: boolean;
  email?: string | null;
  nombres?: string | null;
  apellidos?: string | null;
  telefono?: string | null;
}

export interface DbRole {
  id_rol: string;
  codigo: string;
  nombre: string;
  descripcion?: string | null;
  /** OPERATIVO, HEREDADO o PERSONALIZADO. */
  clase: string;
}

/** Fichas activas de la persona que inició sesión. */
export interface DbFicha {
  id_tutor: string | null;
  id_empleado: string | null;
}

export interface DbPermission {
  id_permiso: string;
  codigo: string;
  descripcion?: string | null;
  modulo?: string | null;
  fuente: 'SUPER_USUARIO' | 'ROL' | 'DIRECTO';
}

/** TypeORM devuelve `[filas, cantidad]` en un UPDATE ... RETURNING, no las filas. */
function affectedRows(result: unknown): number {
  return Array.isArray(result) && typeof result[1] === 'number' ? result[1] : 0;
}

@Injectable()
export class AuthRepository {
  constructor(
    private readonly dataSource: DataSource,
    private readonly passwords: PasswordHasherService,
    private readonly config: ConfigService,
  ) {}

  async getUserByEmail(email: string): Promise<DbUser | null> {
    return this.findUser('LOWER(p.email) = LOWER($1)', email.trim());
  }

  async getUserByLoginIdentifier(identifier: string): Promise<DbUser | null> {
    return this.findUser("LOWER(COALESCE(p.email, '')) = LOWER($1) OR LOWER(u.nombre_usuario) = LOWER($1)", identifier.trim());
  }

  async getUserByIdPersona(personId: string): Promise<DbUser | null> {
    const rows = await this.dataSource.query(
      `SELECT u.id_persona, u.nombre_usuario, u.contrasena_hash, u.tipo_usuario, u.es_super_usuario,
              u.estado_registro, u.debe_cambiar_contrasena,
              p.email, p.nombres, p.apellidos, p.telefono
       FROM persona.persona_usuario u
       LEFT JOIN persona.persona p ON p.id_persona = u.id_persona
       WHERE u.id_persona = $1
       LIMIT 1`,
      [personId],
    ) as DbUser[];
    return rows[0] || null;
  }

  async getRolesByIdPersona(personId: string): Promise<DbRole[]> {
    return this.dataSource.query(
      `SELECT DISTINCT r.id_rol, r.codigo, r.nombre, r.descripcion, r.clase
       FROM seguridad.usuario_rol ur
       INNER JOIN seguridad.rol r ON r.id_rol = ur.id_rol
       WHERE ur.id_persona = $1
         AND LOWER(COALESCE(ur.estado_registro, 'activo')) = 'activo'
         AND LOWER(COALESCE(r.estado_registro, 'activo')) = 'activo'
       ORDER BY r.codigo ASC`,
      [personId],
    ) as Promise<DbRole[]>;
  }

  async getFicha(personId: string): Promise<DbFicha> {
    const [ficha] = await this.dataSource.query(
      `SELECT (SELECT id_tutor FROM persona.persona_tutor WHERE id_persona = $1 AND estado_registro IS NOT FALSE) AS id_tutor,
              (SELECT id_empleado FROM administracion.empleado
                WHERE id_persona = $1 AND LOWER(COALESCE(estado_registro, 'activo')) = 'activo') AS id_empleado`,
      [personId],
    ) as DbFicha[];
    return ficha;
  }

  async getEffectivePermissionsByIdPersona(personId: string): Promise<DbPermission[]> {
    const user = await this.getUserByIdPersona(personId);
    if (!user) return [];
    if (user.es_super_usuario) {
      return this.dataSource.query(
        `SELECT p.id_permiso, p.codigo, p.descripcion, p.modulo, 'SUPER_USUARIO'::text AS fuente
         FROM seguridad.permiso p
         WHERE LOWER(COALESCE(p.estado_registro, 'activo')) = 'activo'
         ORDER BY COALESCE(p.modulo, ''), p.codigo ASC`,
      ) as Promise<DbPermission[]>;
    }

    return this.dataSource.query(
      `WITH direct_denied AS (
          SELECT up.id_permiso FROM seguridad.usuario_permiso up
          INNER JOIN seguridad.permiso p ON p.id_permiso = up.id_permiso
          WHERE up.id_persona = $1 AND up.permitido = false
            AND LOWER(COALESCE(p.estado_registro, 'activo')) = 'activo'
        ), direct_allowed AS (
          SELECT p.id_permiso, p.codigo, p.descripcion, p.modulo, 'DIRECTO'::text AS fuente
          FROM seguridad.usuario_permiso up
          INNER JOIN seguridad.permiso p ON p.id_permiso = up.id_permiso
          WHERE up.id_persona = $1 AND up.permitido = true
            AND p.codigo::text <> ALL($2::text[])
            AND LOWER(COALESCE(p.estado_registro, 'activo')) = 'activo'
        ), role_allowed AS (
          SELECT p.id_permiso, p.codigo, p.descripcion, p.modulo, 'ROL'::text AS fuente
          FROM seguridad.usuario_rol ur
          INNER JOIN seguridad.rol r ON r.id_rol = ur.id_rol
          INNER JOIN seguridad.rol_permiso rp ON rp.id_rol = r.id_rol
          INNER JOIN seguridad.permiso p ON p.id_permiso = rp.id_permiso
          WHERE ur.id_persona = $1
            AND (p.codigo::text <> ALL($2::text[]) OR r.codigo::text = ANY($3::text[]))
            AND LOWER(COALESCE(ur.estado_registro, 'activo')) = 'activo'
            AND LOWER(COALESCE(r.estado_registro, 'activo')) = 'activo'
            AND LOWER(COALESCE(p.estado_registro, 'activo')) = 'activo'
        ), effective AS (
          SELECT * FROM direct_allowed UNION ALL SELECT * FROM role_allowed
        ), ranked AS (
          SELECT DISTINCT ON (e.id_permiso) e.id_permiso, e.codigo, e.descripcion, e.modulo, e.fuente
          FROM effective e
          WHERE NOT EXISTS (SELECT 1 FROM direct_denied d WHERE d.id_permiso = e.id_permiso)
          ORDER BY e.id_permiso, CASE WHEN e.fuente = 'DIRECTO' THEN 0 ELSE 1 END
        )
        SELECT id_permiso, codigo, descripcion, modulo, fuente
        FROM ranked ORDER BY COALESCE(modulo, ''), codigo ASC`,
      [personId, SOLO_DIRECCION, ROLES_DIRECCION],
    ) as Promise<DbPermission[]>;
  }

  async createUser(payload: { id_persona: string; nombre_usuario: string; password: string; tipo_usuario?: string }): Promise<DbUser | null> {
    const passwordHash = await this.passwords.hash(payload.password);
    await this.dataSource.query(
      `INSERT INTO persona.persona_usuario (id_persona, nombre_usuario, contrasena_hash, tipo_usuario, estado_registro)
       VALUES ($1, $2, $3, $4, 'Activo')`,
      [payload.id_persona, payload.nombre_usuario, passwordHash, payload.tipo_usuario || null],
    );
    return this.getUserByIdPersona(payload.id_persona);
  }

  /**
   * Escribe una clave nueva. El trigger de la migración 029 cierra las sesiones del
   * usuario; `keepSessionId` conserva la de quien cambia su propia clave.
   * Devuelve false si la cuenta no existe o si `expectedHash` ya no es el vigente.
   */
  async setPassword(params: {
    idPersona: string;
    newPassword: string;
    mustChange: boolean;
    actorId?: string;
    expectedHash?: string;
    keepSessionId?: string;
  }): Promise<boolean> {
    const passwordHash = await this.passwords.hash(params.newPassword);
    return this.writeHash(params.keepSessionId ?? '', (manager) => manager.query(
      `UPDATE persona.persona_usuario
          SET contrasena_hash = $2,
              debe_cambiar_contrasena = $3,
              id_usuario_modificacion = COALESCE($4::bigint, id_usuario_modificacion)
        WHERE id_persona = $1 AND ($5::text IS NULL OR contrasena_hash = $5)
        RETURNING id_persona`,
      [params.idPersona, passwordHash, params.mustChange, params.actorId ?? null, params.expectedHash ?? null],
    ));
  }

  /**
   * Misma clave, mejor algoritmo: las demás sesiones siguen abiertas. Devuelve el hash con
   * el que queda la cuenta. Si otro ingreso simultáneo ya la actualizó, el hash vigente es
   * el suyo, y solo vale si corresponde a la misma clave.
   */
  async upgradePasswordHash(personId: string, plainPassword: string, expectedHash: string): Promise<string> {
    const passwordHash = await this.passwords.hash(plainPassword);
    const updated = await this.writeHash('todas', (manager) => manager.query(
      `UPDATE persona.persona_usuario SET contrasena_hash = $2
        WHERE id_persona = $1 AND contrasena_hash = $3
        RETURNING id_persona`,
      [personId, passwordHash, expectedHash],
    ));
    if (updated) return passwordHash;
    const current = (await this.getUserByIdPersona(personId))?.contrasena_hash ?? expectedHash;
    return (await this.passwords.verify(plainPassword, current)).valid ? current : expectedHash;
  }

  private writeHash(keepSession: string, update: (manager: EntityManager) => Promise<unknown>): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT set_config('cpa.conservar_sesion', $1, true)`, [keepSession]);
      return affectedRows(await update(manager)) === 1;
    });
  }

  async activateUser(personId: string): Promise<void> {
    await this.dataSource.query(
      `UPDATE persona.persona_usuario SET estado_registro = 'Activo', fecha_modificacion = NOW() WHERE id_persona = $1`,
      [personId],
    );
  }

  async consumeActionToken(personId: string, action: string, plainToken: string): Promise<boolean> {
    const result: unknown = await this.dataSource.query(
      `UPDATE seguridad.usuario_token_accion token
       SET fecha_usado = NOW(), estado_registro = 'Usado'
       WHERE token.ctid = (
         SELECT candidate.ctid
         FROM seguridad.usuario_token_accion candidate
         WHERE candidate.id_persona = $1
           AND candidate.accion = $2
           AND candidate.token_hash = $3
           AND candidate.fecha_usado IS NULL
           AND candidate.fecha_revocado IS NULL
           AND candidate.fecha_expiracion > NOW()
           AND candidate.estado_registro = 'Activo'
         ORDER BY candidate.fecha_expiracion DESC
         LIMIT 1
         FOR UPDATE
       )
       RETURNING token.id_token_accion`,
      [personId, action, sha256(plainToken)],
    );
    return affectedRows(result) === 1;
  }

  async generateActionToken(personId: string, action: string): Promise<{ token: string; fecha_expiracion: string }> {
    const token = generateNumericToken(6);
    const ttlMinutes = Number(this.config.get<string>('ACTION_TOKEN_TTL_MINUTES', '15'));
    const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000);

    await this.dataSource.transaction(async (manager) => {
      await manager.query(
        `UPDATE seguridad.usuario_token_accion
         SET fecha_revocado = NOW(), estado_registro = 'Revocado'
         WHERE id_persona = $1 AND accion = $2 AND fecha_usado IS NULL AND fecha_revocado IS NULL`,
        [personId, action],
      );
      await manager.query(
        `INSERT INTO seguridad.usuario_token_accion
          (id_persona, accion, token_hash, fecha_expiracion, estado_registro, id_usuario_creador)
         VALUES ($1, $2, $3, $4, 'Activo', $1)`,
        [personId, action, sha256(token), expiresAt],
      );
    });

    return { token, fecha_expiracion: expiresAt.toISOString() };
  }

  private async findUser(whereSql: string, identifier: string): Promise<DbUser | null> {
    const rows = await this.dataSource.query(
      `SELECT u.id_persona, u.nombre_usuario, u.contrasena_hash, u.tipo_usuario, u.es_super_usuario,
              u.estado_registro, u.debe_cambiar_contrasena,
              p.email, p.nombres, p.apellidos, p.telefono
       FROM persona.persona_usuario u
       INNER JOIN persona.persona p ON p.id_persona = u.id_persona
       WHERE ${whereSql}
       ORDER BY (LOWER(u.nombre_usuario) = LOWER($1)) DESC, u.id_persona
       LIMIT 1`,
      [identifier],
    ) as DbUser[];
    return rows[0] || null;
  }
}
