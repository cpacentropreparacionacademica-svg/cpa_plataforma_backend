import { HttpStatus } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../../common/errors/error-negocio';

/** En qué caja entra lo cobrado: la tienda elegida o, si solo hay una activa, esa. */
export async function tiendaDeLaCaja(
  manager: Pick<EntityManager, 'query'>,
  idTienda?: number | string | null,
): Promise<number> {
  if (idTienda) return Number(idTienda);

  const rows = (await manager.query(
    `SELECT id_tienda FROM infraestructura.tienda
      WHERE COALESCE(estado_registro, 'Activo') IN ('Activo', 'ACTIVO', 'activo')
      ORDER BY id_tienda
      LIMIT 2`,
  )) as Array<{ id_tienda: unknown }>;

  if (rows.length === 1) return Number(rows[0].id_tienda);

  throw rows.length === 0
    ? new ErrorNegocio(
        HttpStatus.BAD_REQUEST,
        'No hay ninguna tienda activa registrada. Crea una en Infraestructura > Tienda para poder vender en caja.',
        { code: 'SIN_TIENDA_ACTIVA', field: 'id_tienda' },
      )
    : new ErrorNegocio(HttpStatus.BAD_REQUEST, 'Hay varias tiendas activas: elige en cuál se hizo la venta.', {
        code: 'VARIAS_TIENDAS',
        field: 'id_tienda',
      });
}
