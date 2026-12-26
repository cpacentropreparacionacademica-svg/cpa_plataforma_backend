import type { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { tiendaDeLaCaja } from '../../contabilidad/venta-producto/tienda-activa';
import type { SesionPaquetes } from './sesion-paquetes';

/** En qué caja queda lo cobrado. Quien no cierra una caja lo entrega a contabilidad: no hay tienda. */
export async function tiendaDeQuienVende(
  manager: EntityManager,
  { tieneCaja, veTodos }: SesionPaquetes,
  idTienda?: string | null,
): Promise<number | null> {
  if (!tieneCaja) return null;
  try {
    return await tiendaDeLaCaja(manager, idTienda);
  } catch (error) {
    const codigo = error instanceof ErrorNegocio && (error.getResponse() as { error: { code: string } }).error.code;
    if (veTodos && codigo === 'SIN_TIENDA_ACTIVA') return null;
    throw error;
  }
}

/** Lo que cobró un cajero entra a su caja con la fecha en que lo recibió. */
export async function cobrarEnCaja(manager: EntityManager, idPaquete: string, fecha: string, idPersona: string) {
  await manager.query(
    `INSERT INTO contabilidad.caja_paquete (id_paquete_alumno, tipo, fecha, id_cajero, id_tienda, efectivo, qr, glosa, id_usuario)
     SELECT id_paquete_alumno, 'COBRO', $2, id_usuario_creador, id_tienda, efectivo, qr, numero || ' · ' || nombre, $3
       FROM contabilidad.paquete_alumno WHERE id_paquete_alumno = $1 AND id_tienda IS NOT NULL AND efectivo + qr > 0`,
    [idPaquete, fecha, idPersona],
  );
}

/** Saca de esa misma caja todo lo que este paquete había dejado. */
export async function deshacerEnCaja(manager: EntityManager, idPaquete: string, fecha: string, idPersona?: string) {
  await manager.query(
    `INSERT INTO contabilidad.caja_paquete (id_paquete_alumno, tipo, fecha, id_cajero, id_tienda, efectivo, qr, glosa, id_usuario)
     SELECT id_paquete_alumno, 'ANULACION', $2, id_cajero, id_tienda, -SUM(efectivo), -SUM(qr), 'Deshace ' || MIN(glosa), $3
       FROM contabilidad.caja_paquete WHERE id_paquete_alumno = $1 GROUP BY 1, 4, 5 HAVING SUM(efectivo) + SUM(qr) > 0`,
    [idPaquete, fecha, idPersona ?? null],
  );
}
