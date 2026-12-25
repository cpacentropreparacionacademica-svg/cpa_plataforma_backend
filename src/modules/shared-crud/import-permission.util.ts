import { ForbiddenException } from '@nestjs/common';
import { PermissionService } from '../../common/services/permission.service';
import { ResourceConfig } from '../resource-registry';

/**
 * PermissionGuard ve un POST y exige el permiso de crear, pero el modo llega dentro del
 * cuerpo: una importación que actualiza debe exigir además el permiso de editar.
 */
export async function assertImportPermission(
  permissions: PermissionService,
  resource: ResourceConfig,
  mode: 'create' | 'update' | 'upsert',
  authUserId?: string,
): Promise<void> {
  if (mode === 'create' || !authUserId) return;
  const required = resource.permissions?.update;
  if (!required || !(await permissions.hasPermission(authUserId, required))) {
    throw new ForbiddenException('No tienes permiso para actualizar registros mediante importación.');
  }
}
