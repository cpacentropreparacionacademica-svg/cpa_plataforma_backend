import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
import { AuthRepository, DbUser } from './auth.repository';

/** Lo que recibe quien entra, sea con su clave o desde un equipo de confianza. */
@Injectable()
export class SesionAbiertaService {
  constructor(
    private readonly repository: AuthRepository,
    private readonly config: ConfigService,
  ) {}

  async datos(user: DbUser, session?: Record<string, unknown>, sessionToken?: string) {
    const [roles, permissions, ficha] = await Promise.all([
      this.repository.getRolesByIdPersona(String(user.id_persona)),
      this.repository.getEffectivePermissionsByIdPersona(String(user.id_persona)),
      this.repository.getFicha(String(user.id_persona)),
    ]);
    const normalizedPermissions = permissions.map((permission) => ({
      ...permission,
      id_permiso: String(permission.id_permiso),
      idPermiso: String(permission.id_permiso),
      codigoPermiso: permission.codigo,
      moduloPermiso: permission.modulo ?? null,
      descripcionPermiso: permission.descripcion ?? null,
      fuentePermiso: permission.fuente,
    }));
    const normalizedRoles = roles.map((role) => ({
      ...role,
      id_rol: String(role.id_rol),
      idRol: String(role.id_rol),
      codigoRol: role.codigo,
      nombreRol: role.nombre,
    }));
    return {
      user: this.usuario(user),
      ficha,
      session: session ? { ...session, permissions: normalizedPermissions, permisos: normalizedPermissions } : undefined,
      sessionToken,
      tokenType: sessionToken ? 'Opaque' : undefined,
      roles: normalizedRoles,
      roles_usuario: normalizedRoles,
      permissions: normalizedPermissions,
      permisos: normalizedPermissions,
      permissionCodes: normalizedPermissions.map((permission) => permission.codigo),
      codigosPermiso: normalizedPermissions.map((permission) => permission.codigo),
    };
  }

  ponerCookie(response: Response, token: string): void {
    response.cookie(this.config.get<string>('SESSION_COOKIE_NAME', 'cpa_session'), token, this.cookieOptions());
  }

  quitarCookie(response: Response): void {
    response.clearCookie(this.config.get<string>('SESSION_COOKIE_NAME', 'cpa_session'), this.cookieOptions());
  }

  private cookieOptions() {
    return {
      httpOnly: true,
      secure: this.config.get<string>('SESSION_COOKIE_SECURE', 'false') === 'true',
      sameSite: this.config.get<'lax' | 'strict' | 'none'>('SESSION_SAME_SITE', 'lax'),
      maxAge: Number(this.config.get<string>('SESSION_TTL_MINUTES', '480')) * 60 * 1000,
      path: '/',
    } as const;
  }

  usuario(user: DbUser) {
    const { contrasena_hash: _password, ...safeUser } = user;
    return { ...safeUser, idPersona: String(user.id_persona), id_persona: String(user.id_persona) };
  }
}
