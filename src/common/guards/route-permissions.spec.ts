import { ExecutionContext, ForbiddenException, Type } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { AppModule } from '../../app.module';
import { RESOURCES } from '../../modules/resource-registry';
import { AUTHENTICATED_ONLY_KEY } from '../decorators/authenticated-only.decorator';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { REQUIRE_PERMISSION_KEY, RequirePermission } from '../decorators/require-permission.decorator';
import { RESOURCE_MODULE_KEY } from '../decorators/resource-module.decorator';
import { controladoresDe } from '../../../test/support/rutas';
import { PermissionService } from '../services/permission.service';
import { PermissionGuard } from './permission.guard';

type Handler = (...parameters: unknown[]) => unknown;

function collectRoutes(): Array<{ name: string; path: string; handler: Handler; controller: Type }> {
  return controladoresDe(AppModule).flatMap((controller) =>
    Object.getOwnPropertyNames(controller.prototype).flatMap((name) => {
      if (name === 'constructor') return [];
      const handler = (controller.prototype as Record<string, Handler>)[name];
      const path =
        typeof handler === 'function' ? (Reflect.getMetadata(PATH_METADATA, handler) as string | undefined) : undefined;
      return path === undefined ? [] : [{ name: `${controller.name}.${name}`, path, handler, controller }];
    }),
  );
}

describe('Autorización declarada en cada ruta', () => {
  const reflector = new Reflector();
  const routes = collectRoutes();

  it('encuentra las rutas de la aplicación', () => {
    expect(routes.length).toBeGreaterThan(90);
  });

  it('ninguna ruta queda sin decir cómo se autoriza', () => {
    const undeclared = routes.filter(({ path, handler, controller }) => {
      const read = (key: string) => reflector.getAllAndOverride<unknown>(key, [handler, controller]);
      if (read(IS_PUBLIC_KEY) || read(AUTHENTICATED_ONLY_KEY) || read(REQUIRE_PERMISSION_KEY)) return false;
      return !(read(RESOURCE_MODULE_KEY) && path.includes(':resourcePath'));
    });
    expect(undeclared.map(({ name }) => name)).toEqual([]);
  });

  it('las rutas públicas son solo las conocidas', () => {
    const open = routes.filter(({ handler, controller }) =>
      reflector.getAllAndOverride(IS_PUBLIC_KEY, [handler, controller]),
    );
    expect(open.map(({ path }) => path).sort()).toEqual([
      'fotos/:idFoto',
      'health',
      'health/live',
      'health/ready',
      'publicAuth/activate-user',
      'publicAuth/change-password',
      'publicAuth/login',
      'publicAuth/login-equipo',
      'publicAuth/login-llave',
      'publicAuth/login-llave/opciones',
      'publicAuth/request-new-password-token',
      'publicAuth/signup',
    ]);
  });

  it('cada recurso del CRUD declara permiso para leer, crear y editar', () => {
    const incomplete = RESOURCES.filter(
      ({ permissions }) => !permissions?.read?.trim() || !permissions.create?.trim() || !permissions.update?.trim(),
    );
    expect(incomplete.map(({ key }) => key)).toEqual([]);
  });
});

describe('PermissionGuard niega por defecto', () => {
  class Sample {
    withoutDeclaration(): void {}

    @RequirePermission('')
    withEmptyPermission(): void {}
  }

  const hasPermission = jest.fn().mockResolvedValue(true);
  const guard = new PermissionGuard(
    new Reflector(),
    { get: () => 'true' } as unknown as ConfigService,
    { hasPermission } as unknown as PermissionService,
  );
  const contextFor = (handler: Handler) =>
    ({
      getHandler: () => handler,
      getClass: () => Sample,
      switchToHttp: () => ({ getRequest: () => ({ method: 'GET', params: {}, user: { idPersona: '1' } }) }),
    }) as unknown as ExecutionContext;

  it.each(['withoutDeclaration', 'withEmptyPermission'] as const)('%s responde 403', async (name) => {
    await expect(guard.canActivate(contextFor(Sample.prototype[name]))).rejects.toBeInstanceOf(ForbiddenException);
    expect(hasPermission).not.toHaveBeenCalled();
  });
});
