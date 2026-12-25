import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { ALLOW_PENDING_PASSWORD_KEY, AUTHENTICATED_ONLY_KEY } from '../decorators/authenticated-only.decorator';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { REQUIRE_PERMISSION_KEY } from '../decorators/require-permission.decorator';
import { RESOURCE_MODULE_KEY } from '../decorators/resource-module.decorator';
import { PermissionService } from '../services/permission.service';
import { AuthUser } from '../types/auth-user.type';
import { getResourceConfig } from '../../modules/resource-registry';

type RequestWithAuth = Request & {
  user?: AuthUser;
};

type CrudAction = 'create' | 'read' | 'update';

/** El frontend reconoce este código para llevar al usuario a cambiar su clave. */
export const PASSWORD_CHANGE_REQUIRED_CODE = 'CAMBIO_CLAVE_OBLIGATORIO';

/**
 * Niega por defecto: una ruta pasa si es pública, si declara @AuthenticatedOnly /
 * @OwnAccount, o si el usuario tiene el permiso que la ruta o su recurso exigen. Una ruta
 * que no declara nada, un recurso desconocido o un permiso vacío responden 403.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly config: ConfigService,
    private readonly permissions: PermissionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) return true;

    const authRequired = this.config.get<string>('AUTH_REQUIRED', 'true') === 'true';
    if (!authRequired) return true;

    const request = context.switchToHttp().getRequest<RequestWithAuth>();
    const user = request.user;

    if (!user) {
      throw new UnauthorizedException('Usuario no autenticado.');
    }

    const targets = [context.getHandler(), context.getClass()];

    if (
      user.debe_cambiar_contrasena &&
      !this.reflector.getAllAndOverride<boolean>(ALLOW_PENDING_PASSWORD_KEY, targets)
    ) {
      throw new ForbiddenException({
        message: 'Tu clave es temporal. Cámbiala para continuar.',
        code: PASSWORD_CHANGE_REQUIRED_CODE,
      });
    }

    if (user.es_super_usuario) return true;
    if (this.reflector.getAllAndOverride<boolean>(AUTHENTICATED_ONLY_KEY, targets)) return true;

    const requiredPermission = this.resolveRequiredPermission(request, targets);
    if (!requiredPermission) throw new ForbiddenException('No tienes permiso para usar esta función.');

    await this.assertPermission(String(user.idPersona ?? user.id_persona), requiredPermission);
    return true;
  }

  /**
   * Los endpoints de ruta literal (sin `:resourcePath`) declaran su permiso con
   * @RequirePermission; los del CRUD genérico lo toman del registro de recursos.
   */
  private resolveRequiredPermission(
    request: Request,
    targets: Parameters<Reflector['getAllAndOverride']>[1],
  ): string | undefined {
    const explicitPermission = this.reflector.getAllAndOverride<string | undefined>(REQUIRE_PERMISSION_KEY, targets);
    if (explicitPermission !== undefined) return explicitPermission;

    const moduleName = this.reflector.getAllAndOverride<string | undefined>(RESOURCE_MODULE_KEY, targets);
    const resourcePath = this.normalizeParam(request.params?.resourcePath);
    if (!moduleName || !resourcePath) return undefined;

    return getResourceConfig(moduleName, resourcePath)?.permissions?.[this.resolveCrudAction(request.method)];
  }

  private async assertPermission(userId: string, permission: string): Promise<void> {
    const hasPermission = await this.permissions.hasPermission(userId, permission);

    if (!hasPermission) {
      throw new ForbiddenException(`No tienes permiso para ejecutar ${permission}.`);
    }
  }

  private normalizeParam(value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? value[0] : value;
  }

  private resolveCrudAction(method: string): CrudAction {
    if (method === 'POST') return 'create';
    if (method === 'PUT' || method === 'PATCH') return 'update';
    return 'read';
  }
}
