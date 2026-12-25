import { applyDecorators, SetMetadata } from '@nestjs/common';

export const AUTHENTICATED_ONLY_KEY = 'authenticatedOnly';
export const ALLOW_PENDING_PASSWORD_KEY = 'allowPendingPassword';

/**
 * La ruta solo necesita una sesión válida porque trata de la propia cuenta.
 *
 * PermissionGuard niega toda ruta que no declare cómo se autoriza; esta es la forma
 * explícita de decir «cualquier usuario con sesión», nunca la ausencia de decorador.
 */
export const AuthenticatedOnly = () => SetMetadata(AUTHENTICATED_ONLY_KEY, true);

/** Como AuthenticatedOnly, y además disponible mientras la clave sea temporal. */
export const OwnAccount = () =>
  applyDecorators(SetMetadata(AUTHENTICATED_ONLY_KEY, true), SetMetadata(ALLOW_PENDING_PASSWORD_KEY, true));
