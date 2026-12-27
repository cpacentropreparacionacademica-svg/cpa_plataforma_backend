import type { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { tiendaDeLaCaja } from '../../contabilidad/venta-producto/tienda-activa';
import type { SesionPaquetes } from './sesion-paquetes';

/** En qué caja queda lo cobrado. Quien no cierra una caja lo entrega a contabilidad: no hay tienda. */
export async function tiendaDeQuienVende(
  manager: EntityManager,
  { tieneCaja, veTodos }: Pick<SesionPaquetes, 'tieneCaja' | 'veTodos'>,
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

/** Igual, con el cobro de una matrícula. */
export async function cobrarMatriculaEnCaja(manager: EntityManager, id: string, fecha: string, idPersona: string) {
  await manager.query(
    `INSERT INTO contabilidad.caja_paquete (id_declaracion, tipo, fecha, id_cajero, id_tienda, efectivo, qr, glosa, id_usuario)
     SELECT d.id_declaracion, 'COBRO', $2, d.id_usuario_creador, d.id_tienda, a.efectivo, a.qr,
            left(d.numero || ' · Matrícula · ' || cv.nombre_version, 300), $3
       FROM contabilidad.declaracion_cobro d JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version)
       JOIN servicios_educativos.inscripcion_curso i USING (id_inscripcion)
       JOIN servicios_educativos.curso_version cv USING (id_curso_version)
      WHERE d.id_declaracion = $1 AND d.id_tienda IS NOT NULL AND a.efectivo + a.qr > 0`,
    [id, fecha, idPersona],
  );
}

/** Igual, con un cobro de ventanilla entero. */
export async function cobrarCobroEnCaja(manager: EntityManager, id: string, fecha: string, idPersona: string) {
  await manager.query(
    `INSERT INTO contabilidad.caja_paquete (id_cobro, tipo, fecha, id_cajero, id_tienda, efectivo, qr, glosa, id_usuario)
     SELECT c.id_cobro, 'COBRO', $2, c.id_usuario_creador, c.id_tienda, c.efectivo, c.qr,
            left(c.numero || ' · ' || (SELECT string_agg(r.concepto, ', ' ORDER BY r.orden) FROM contabilidad.cobro_caja_renglon r
                                        WHERE r.id_cobro = c.id_cobro AND r.version = c.version), 300), $3
       FROM contabilidad.cobro_caja c WHERE c.id_cobro = $1 AND c.id_tienda IS NOT NULL AND c.efectivo + c.qr > 0`,
    [id, fecha, idPersona],
  );
}

/** Saca de esa misma caja todo lo que ese documento había dejado. */
export async function deshacerEnCaja(
  manager: EntityManager,
  id: string,
  fecha: string,
  idPersona?: string,
  documento: 'id_paquete_alumno' | 'id_declaracion' | 'id_cobro' = 'id_paquete_alumno',
) {
  await manager.query(
    `INSERT INTO contabilidad.caja_paquete (${documento}, tipo, fecha, id_cajero, id_tienda, efectivo, qr, glosa, id_usuario)
     SELECT ${documento}, 'ANULACION', $2, id_cajero, id_tienda, -SUM(efectivo), -SUM(qr), left('Deshace ' || MIN(glosa), 300), $3
       FROM contabilidad.caja_paquete WHERE ${documento} = $1 GROUP BY 1, 4, 5 HAVING SUM(efectivo) + SUM(qr) > 0`,
    [id, fecha, idPersona ?? null],
  );
}
