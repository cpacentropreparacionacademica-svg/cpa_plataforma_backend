import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isIP } from 'net';
import { DataSource, EntityManager } from 'typeorm';
import { AuthUser } from '../types/auth-user.type';
import { generateOpaqueToken, sha256 } from '../utils/crypto.util';

export interface NewSessionParams {
  idPersona: string;
  /** Hash con el que se acaba de verificar la clave. */
  verifiedPasswordHash: string;
  /** Huella del equipo: `sha256` de su `deviceToken`. */
  huellaEquipo: string;
  /** `PASSWORD` si se acaba de escribir la clave; `EQUIPO` si entró desde un equipo de confianza. */
  tipo: 'PASSWORD' | 'EQUIPO';
  ip?: string | null;
  userAgent?: string | null;
}

/**
 * Sesiones opacas guardadas en PostgreSQL.
 *
 * No se guardan en caché: una desactivación, un cambio de clave o de rol debe valer en la
 * siguiente petición, y la búsqueda es una lectura por índice.
 */
@Injectable()
export class OpaqueSessionService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly config: ConfigService,
  ) {}

  /**
   * Abre la sesión solo si el usuario sigue activo y con la clave que se verificó.
   * El bloqueo de fila ordena este alta con un cambio de clave simultáneo: o la sesión
   * nace antes y el cambio la cierra, o el cambio va primero y aquí no nace nada.
   */
  async createSession(
    params: NewSessionParams,
    db: DataSource | EntityManager = this.dataSource,
  ): Promise<{ session: Record<string, unknown>; token: string } | null> {
    const token = generateOpaqueToken();
    const metadata = { sessionTokenHash: sha256(token), deviceTokenHash: params.huellaEquipo };

    const rows = await db.query(
      `WITH usuario AS (
         SELECT id_persona FROM persona.persona_usuario
          WHERE id_persona = $1
            AND contrasena_hash = $5
            AND LOWER(COALESCE(estado_registro, 'activo')) = 'activo'
          FOR SHARE
       )
       INSERT INTO seguridad.sesion (id_persona, ip_acceso, user_agent, tipo_login, esta_activa, metadata)
       SELECT id_persona, $2, $3, $6, true, $4::jsonb FROM usuario
       RETURNING id_sesion, id_persona, ip_acceso, user_agent, tipo_login, timestamp_login, esta_activa`,
      [
        params.idPersona,
        params.ip && isIP(params.ip) ? params.ip : null,
        params.userAgent || null,
        JSON.stringify(metadata),
        params.verifiedPasswordHash,
        params.tipo,
      ],
    ) as Record<string, unknown>[];

    return rows[0] ? { session: rows[0], token } : null;
  }

  async getUserFromSessionToken(token: string): Promise<AuthUser | null> {
    const ttlMinutes = Number(this.config.get<string>('SESSION_TTL_MINUTES', '480'));

    const rows = await this.dataSource.query(
      `SELECT
          s.id_sesion,
          u.id_persona,
          u.nombre_usuario,
          u.tipo_usuario,
          u.es_super_usuario,
          u.debe_cambiar_contrasena,
          p.email,
          p.nombres,
          p.apellidos
       FROM seguridad.sesion s
       INNER JOIN persona.persona_usuario u ON u.id_persona = s.id_persona
       LEFT JOIN persona.persona p ON p.id_persona = u.id_persona
       WHERE s.esta_activa = true
         AND s.timestamp_logout IS NULL
         AND s.metadata->>'sessionTokenHash' = $1
         AND s.timestamp_login >= NOW() - ($2 || ' minutes')::interval
         AND LOWER(COALESCE(u.estado_registro, 'activo')) = 'activo'
       LIMIT 1`,
      [sha256(token), ttlMinutes],
    ) as Array<AuthUser & { id_sesion: string }>;

    const user = rows[0];
    if (!user) return null;

    return {
      ...user,
      idPersona: String(user.id_persona),
      id_persona: String(user.id_persona),
      id_sesion: String(user.id_sesion),
    };
  }

  /** ¿Este usuario ya entró con su clave desde el dispositivo que presenta el token? */
  async isKnownDevice(idPersona: string, deviceToken: string): Promise<boolean> {
    const rows = await this.dataSource.query(
      `SELECT 1 FROM seguridad.sesion
        WHERE id_persona = $1
          AND timestamp_login >= NOW() - INTERVAL '90 days'
          AND metadata->>'deviceTokenHash' = $2
        LIMIT 1`,
      [idPersona, sha256(deviceToken)],
    ) as unknown[];
    return rows.length > 0;
  }

  async closeSession(token: string): Promise<void> {
    await this.dataSource.query(
      `UPDATE seguridad.sesion
       SET esta_activa = false, timestamp_logout = NOW(), tipo_logout = 'MANUAL'
       WHERE metadata->>'sessionTokenHash' = $1 AND timestamp_logout IS NULL`,
      [sha256(token)],
    );
  }
}
