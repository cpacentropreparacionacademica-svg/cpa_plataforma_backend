import { HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { PermissionService } from '../../common/services/permission.service';
import { ResourceConfig } from '../resource-registry';

/** Registrar algo sin su asiento es decisión de quien lleva los libros. */
export const PERMISO_SIN_ASIENTO = 'CONTABILIDAD.TRANSACCION.CON_MOVIMIENTOS';

/** Altas que mueven dinero o existencias y tienen una tarea que sí genera su asiento. */
const CON_TAREA: Record<string, string> = {
  'inventario.bien_lote': 'Usa «Registrar una compra»',
  'inventario.movimiento_detalle': 'Usa «Corregir existencias»',
  'deuda.deuda': 'Usa «Registrar una deuda»',
  'deuda.pago': 'Usa «Pagar una cuota»',
};

/**
 * El formulario con todos los campos sigue disponible para contabilidad, que verá lo registrado
 * en «Registros sin asiento». Mover algo de un espacio a otro no cambia su valor: no lo limita.
 */
export async function assertAltaSinAsiento(
  permisos: PermissionService,
  resource: ResourceConfig,
  filas: Array<Record<string, unknown>>,
  actor?: string,
): Promise<void> {
  const tabla = `${resource.schema}.${resource.tableName}`;
  const tarea = CON_TAREA[tabla];
  if (!tarea || !actor) return;
  if (tabla === 'inventario.movimiento_detalle' && filas.every(esTraspaso)) return;
  if (await permisos.hasPermission(actor, PERMISO_SIN_ASIENTO)) return;
  throw new ErrorNegocio(
    HttpStatus.FORBIDDEN,
    `${tarea}, que también lo anota en contabilidad. Sin asiento solo puede registrarlo contabilidad.`,
    { code: 'SIN_PERMISO' },
  );
}

const esTraspaso = (fila: Record<string, unknown>): boolean => {
  const tipo = String(fila?.tipo_movimiento ?? '').toUpperCase();
  return tipo === 'TRASPASO' || (!tipo && Boolean(fila?.id_espacio_entrada) && Boolean(fila?.id_espacio_salida));
};
