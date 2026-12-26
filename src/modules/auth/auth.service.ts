import { BadRequestException, ConflictException, ForbiddenException, HttpStatus, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Response } from 'express';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { PasswordHasherService } from '../../common/security/password-hasher.service';
import { assertPasswordPolicy, generateTemporaryPassword, isRetiredPassword } from '../../common/security/password-policy';
import { RegistroAuditoriaService } from '../../common/auditoria/registro-auditoria.service';
import { GrantPolicyService } from '../../common/services/grant-policy.service';
import { construirMenu, pantallaDeInicio } from '../../common/permisos/menu.catalogo';
import { OpaqueSessionService } from '../../common/services/opaque-session.service';
import { AuthUser } from '../../common/types/auth-user.type';
import { generateOpaqueToken } from '../../common/utils/crypto.util';
import { AuthRepository, DbUser } from './auth.repository';
import { ActivateUserDto, ChangeOwnPasswordDto, ChangePasswordDto, LoginDto, RequestPasswordTokenDto, SignupDto } from './dto/auth.dto';
import { LoginThrottleService } from './login-throttle.service';

const INVALID_CREDENTIALS = 'Credenciales inválidas.';

@Injectable()
export class AuthService {
  constructor(
    private readonly repository: AuthRepository,
    private readonly sessions: OpaqueSessionService,
    private readonly passwords: PasswordHasherService,
    private readonly throttle: LoginThrottleService,
    private readonly config: ConfigService,
    private readonly grants: GrantPolicyService,
    private readonly auditoria: RegistroAuditoriaService,
  ) {}

  async login(dto: LoginDto, params: { ip?: string | null; userAgent?: string | null }, response: Response) {
    const identifier = String(dto.email || dto.nombre_usuario || dto.usuario || '').trim();
    if (!identifier) throw new UnauthorizedException(INVALID_CREDENTIALS);

    const user = await this.repository.getUserByLoginIdentifier(identifier);
    const knownDeviceToken = user && dto.device_token && (await this.sessions.isKnownDevice(String(user.id_persona), dto.device_token))
      ? dto.device_token
      : undefined;
    const attempt = await this.throttle.reserveLogin({ ip: params.ip, identifier, knownDeviceToken });

    const verification = user
      ? await this.passwords.verify(dto.password, user.contrasena_hash)
      : { valid: false, needsUpgrade: false };
    // Un hash que no es scrypt se comprueba al instante: se iguala el tiempo con el resto.
    if (!user?.contrasena_hash.startsWith('scrypt$')) await this.passwords.simulateVerification(dto.password);
    if (!user || !verification.valid) {
      await this.auditoria.evento('INGRESO_FALLIDO', 'persona.persona_usuario', user?.id_persona);
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }

    // La clave era correcta: a partir de aquí el mensaje puede decir la verdad.
    await this.throttle.loginSucceeded(attempt);
    if (String(user.estado_registro ?? 'activo').toLowerCase() !== 'activo') {
      throw new UnauthorizedException('Tu usuario está desactivado. Consulta con administración.');
    }
    if (isRetiredPassword(dto.password)) {
      throw new UnauthorizedException('Esa clave fue dada de baja por seguridad. Pide una clave temporal a administración.');
    }

    const verifiedPasswordHash = verification.needsUpgrade
      ? await this.repository.upgradePasswordHash(String(user.id_persona), dto.password, user.contrasena_hash)
      : user.contrasena_hash;
    const deviceToken = knownDeviceToken ?? generateOpaqueToken(32);
    const createdSession = await this.sessions.createSession({
      idPersona: String(user.id_persona),
      verifiedPasswordHash,
      deviceToken,
      ip: params.ip,
      userAgent: params.userAgent,
    });
    // La cuenta cambió entre la verificación y el alta de la sesión.
    if (!createdSession) throw new UnauthorizedException(INVALID_CREDENTIALS);

    this.setSessionCookie(response, createdSession.token);
    const sessionPayload = await this.buildSessionPayload(user, createdSession.session, createdSession.token);
    return { success: true, message: 'Login exitoso.', data: { ...sessionPayload, deviceToken } };
  }

  async signup(dto: SignupDto) {
    if (this.config.get<string>('ENABLE_PUBLIC_SIGNUP', 'false') !== 'true') {
      throw new ForbiddenException('El registro público está deshabilitado.');
    }
    if (await this.repository.getUserByIdPersona(dto.id_persona)) {
      throw new ConflictException('La persona ya tiene usuario registrado.');
    }
    assertPasswordPolicy(dto.password, dto.nombre_usuario);
    const user = await this.repository.createUser(dto);
    return { success: true, message: 'Usuario creado correctamente.', data: { user: user ? this.toSafeUser(user) : null } };
  }

  async me(personId?: string | null) {
    if (!personId) throw new UnauthorizedException('Usuario no autenticado.');
    const user = await this.repository.getUserByIdPersona(personId);
    if (!user) throw new NotFoundException('Usuario no encontrado.');
    return { success: true, message: 'Sesión obtenida correctamente.', data: await this.buildSessionPayload(user) };
  }

  /** Lo que esta persona puede usar, listo para pintar el menú. */
  async menu(personId: string) {
    const user = await this.repository.getUserByIdPersona(personId);
    if (!user) throw new NotFoundException('Usuario no encontrado.');
    const [roles, permissions, ficha] = await Promise.all([
      this.repository.getRolesByIdPersona(personId),
      this.repository.getEffectivePermissionsByIdPersona(personId),
      this.repository.getFicha(personId),
    ]);
    const permisos = permissions.map(({ codigo }) => codigo);
    return {
      success: true,
      message: 'Menú obtenido.',
      data: {
        usuario: {
          id_persona: String(user.id_persona),
          nombre_usuario: user.nombre_usuario,
          nombre: [user.nombres, user.apellidos].filter(Boolean).join(' '),
          es_super_usuario: user.es_super_usuario,
        },
        roles: roles.map(({ codigo, nombre, clase }) => ({ codigo, nombre, clase })),
        ficha,
        inicio: pantallaDeInicio(roles.map(({ codigo }) => codigo), user.es_super_usuario),
        permisos,
        menu: construirMenu(new Set(permisos), ficha.id_tutor !== null),
      },
    };
  }

  async logout(sessionToken: string | undefined, response: Response) {
    if (sessionToken) await this.sessions.closeSession(sessionToken);
    this.clearSessionCookie(response);
    return { success: true, message: 'Sesión cerrada correctamente.' };
  }

  /** Cambio de la clave propia. Cierra las demás sesiones y conserva la actual. */
  async changeOwnPassword(actor: AuthUser, dto: ChangeOwnPasswordDto) {
    const user = await this.repository.getUserByIdPersona(actor.idPersona);
    if (!user) throw new UnauthorizedException('Usuario no autenticado.');

    const attempt = await this.throttle.reserveCurrentPassword(actor.idPersona);
    const { valid } = await this.passwords.verify(dto.current_password, user.contrasena_hash);
    // 400 y no 401: un 401 le dice al frontend que la sesión terminó.
    if (!valid) {
      throw new ErrorNegocio(HttpStatus.BAD_REQUEST, 'La clave actual no es correcta.', {
        code: 'CLAVE_ACTUAL_INCORRECTA',
        field: 'current_password',
      });
    }
    await this.throttle.loginSucceeded(attempt);

    if (dto.new_password === dto.current_password) {
      throw new ErrorNegocio(HttpStatus.BAD_REQUEST, 'La clave nueva debe ser distinta de la actual.', {
        code: 'DATO_INVALIDO',
        field: 'new_password',
      });
    }
    assertPasswordPolicy(dto.new_password, user.nombre_usuario);

    const changed = await this.repository.setPassword({
      idPersona: actor.idPersona,
      newPassword: dto.new_password,
      mustChange: false,
      actorId: actor.idPersona,
      expectedHash: user.contrasena_hash,
      keepSessionId: actor.id_sesion,
    });
    if (!changed) throw new ConflictException('La clave cambió mientras se procesaba la solicitud. Inicia sesión de nuevo.');
    return { success: true, message: 'Clave actualizada. Se cerraron tus demás sesiones.', data: {} };
  }

  /**
   * Un administrador asigna una clave temporal. Se genera aquí y se devuelve una sola vez;
   * el usuario debe cambiarla al entrar y todas sus sesiones quedan cerradas.
   */
  async assignTemporaryPassword(actor: AuthUser, targetId: string) {
    if (targetId === actor.idPersona) {
      throw new BadRequestException('Para tu propia cuenta usa el cambio de clave.');
    }
    const target = await this.repository.getUserByIdPersona(targetId);
    if (!target) throw new NotFoundException('Usuario no encontrado.');
    await this.grants.assertCanManageAccount(actor.idPersona, targetId);

    const temporaryPassword = generateTemporaryPassword();
    await this.repository.setPassword({
      idPersona: targetId,
      newPassword: temporaryPassword,
      mustChange: true,
      actorId: actor.idPersona,
    });
    return {
      success: true,
      message: 'Clave temporal asignada. Entrégala en persona: no se volverá a mostrar.',
      data: { id_persona: targetId, nombre_usuario: target.nombre_usuario, clave_temporal: temporaryPassword },
    };
  }

  async changePassword(dto: ChangePasswordDto) {
    const user = await this.consumeActionToken(dto.email, 'CAMBIAR_CONTRASENA', dto.token_confirm);
    assertPasswordPolicy(dto.new_password, user.nombre_usuario);
    await this.repository.setPassword({ idPersona: String(user.id_persona), newPassword: dto.new_password, mustChange: false });
    return { success: true, message: 'Contraseña actualizada correctamente.', data: {} };
  }

  async activateUser(dto: ActivateUserDto) {
    const user = await this.consumeActionToken(dto.email, 'VALIDAR_USUARIO', dto.token_confirm);
    await this.repository.activateUser(String(user.id_persona));
    return { success: true, message: 'Usuario activado correctamente.', data: {} };
  }

  async requestNewPasswordToken(dto: RequestPasswordTokenDto) {
    this.assertTokenResetEnabled();
    await this.throttle.reserveActionToken(`solicitud:${dto.email}`);
    const user = await this.repository.getUserByEmail(dto.email);
    const token = user ? await this.repository.generateActionToken(String(user.id_persona), 'CAMBIAR_CONTRASENA') : null;
    return {
      success: true,
      message: 'Si la cuenta existe, se generó una instrucción de recuperación.',
      data: this.config.get<string>('NODE_ENV') === 'test' ? token : undefined,
    };
  }

  private async consumeActionToken(email: string, action: string, token: string): Promise<DbUser> {
    this.assertTokenResetEnabled();
    const attempt = await this.throttle.reserveActionToken(email);
    const user = await this.repository.getUserByEmail(email);
    if (!user || !(await this.repository.consumeActionToken(String(user.id_persona), action, token))) {
      throw new UnauthorizedException('Token inválido o expirado.');
    }
    await this.throttle.loginSucceeded(attempt);
    return user;
  }

  /**
   * El código no se envía por ningún medio todavía, así que estas rutas públicas solo
   * servirían para adivinarlo. Quedan cerradas hasta que exista un canal de entrega.
   */
  private assertTokenResetEnabled(): void {
    if (this.config.get<string>('ENABLE_TOKEN_PASSWORD_RESET', 'false') === 'true') return;
    throw new ForbiddenException('La recuperación por código no está habilitada. Pide una clave temporal a administración.');
  }

  private async buildSessionPayload(user: DbUser, session?: Record<string, unknown>, sessionToken?: string) {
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
      user: this.toSafeUser(user),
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

  private setSessionCookie(response: Response, token: string): void {
    response.cookie(this.config.get<string>('SESSION_COOKIE_NAME', 'cpa_session'), token, this.cookieOptions());
  }

  private clearSessionCookie(response: Response): void {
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

  private toSafeUser(user: DbUser) {
    const { contrasena_hash: _password, ...safeUser } = user;
    return { ...safeUser, idPersona: String(user.id_persona), id_persona: String(user.id_persona) };
  }
}
