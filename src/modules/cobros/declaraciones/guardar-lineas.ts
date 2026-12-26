import type { EntityManager } from 'typeorm';
import type { LineaDeclarada } from '../dominio/cuadre';

/** Una versión nueva de lo declarado. Las anteriores no se tocan. */
export async function guardarLineas(manager: EntityManager, id: string, version: number, lineas: LineaDeclarada[]) {
  await manager.query(
    `INSERT INTO contabilidad.declaracion_alumno
       (id_declaracion, version, id_estudiante, falta, precio, efectivo, qr, referencia_qr, minutos_paquete, valor_paquete,
        saldo_a_favor, debe, queda_a_favor, descuento, descuento_motivo, descuento_por, por_autorizar)
     SELECT $1, $2, x.id_estudiante, x.falta, x.precio, x.efectivo, x.qr, x.referencia_qr, x.minutos_paquete, x.valor_paquete,
            x.saldo_a_favor, x.debe, x.queda_a_favor, x.descuento, x.descuento_motivo, x.descuento_por, x.por_autorizar
       FROM jsonb_to_recordset($3::jsonb) AS x(id_estudiante bigint, falta boolean, precio numeric, efectivo numeric, qr numeric,
         referencia_qr text, minutos_paquete int, valor_paquete numeric, saldo_a_favor numeric, debe numeric, queda_a_favor numeric, descuento numeric,
         descuento_motivo text, descuento_por bigint,
         por_autorizar numeric)`,
    [id, version, JSON.stringify(lineas)],
  );
}
