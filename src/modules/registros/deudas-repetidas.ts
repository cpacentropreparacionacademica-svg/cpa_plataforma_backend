import { HttpStatus } from '@nestjs/common';
import { Cuerpo } from './dominio/cuerpo';
import { bs, centavos } from './dominio/importe';
import type { Fila, Tarea } from './registro.service';

const { CONFLICT } = HttpStatus;

/** El proveedor ya está bloqueado: la segunda persona espera y encuentra la primera deuda. */
export async function exigirDeudaNueva({ manager }: Tarea, cuerpo: Cuerpo, deuda: unknown[]): Promise<void> {
  const iguales = (await manager.query(
    `SELECT 1 FROM deuda.deuda
      WHERE id_proveedor = $1 AND monto_inicial = $2 AND fecha_inicio = $3 AND estado <> 'ANULADO' LIMIT 1`,
    deuda,
  )) as unknown[];
  if (!iguales.length) return;
  throw cuerpo.error(
    'es_otra',
    'Ya está registrada una deuda igual: la misma persona o empresa, el mismo monto y el mismo día. Confirma solo si es otra.',
    'YA_EXISTE',
    CONFLICT,
  );
}

/** Una compra registrada como «por pagar» ya es una deuda: anotarla aquí la duplicaría. */
export async function exigirQueNoSeaCompra({ manager }: Tarea, cuerpo: Cuerpo, idProveedor: string): Promise<void> {
  const [{ saldo }] = (await manager.query(
    'SELECT COALESCE(sum(saldo), 0) AS saldo FROM contabilidad.v_compra_saldo WHERE id_proveedor = $1',
    [idProveedor],
  )) as Fila[];
  if (!centavos(saldo)) return;
  throw cuerpo.error(
    'es_otra',
    `Ya se le deben ${bs(centavos(saldo))} por compras registradas. Si es la misma deuda, no la repitas.`,
    'POSIBLE_DUPLICADO',
    CONFLICT,
  );
}
