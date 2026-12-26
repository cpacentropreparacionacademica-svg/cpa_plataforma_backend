import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { toMoneyNumber, toOptionalString } from '../../../common/utils/accounting.util';
import { PagosClase, ReferenciasRegistro, VentaClaseItem } from './venta-clase.types';

/** Inicio y fin de la fila. Una salida anterior a la llegada es del día siguiente. */
export function horarioDe(item: VentaClaseItem): [string, string] {
  const fin = new Date(`${item.fecha}T00:00:00Z`);
  if (String(item.horaSalida) <= String(item.horaIngreso)) fin.setUTCDate(fin.getUTCDate() + 1);
  return [`${item.fecha}T${item.horaIngreso}`, `${fin.toISOString().slice(0, 10)}T${item.horaSalida}`];
}

/** SQL del parte de clases. Mantiene el orquestador libre de consultas. */
@Injectable()
export class VentaClaseRepository {
  async buscarClase(manager: EntityManager, idClase: number): Promise<Record<string, unknown> | undefined> {
    const rows = (await manager.query(`SELECT * FROM servicios_educativos.clase_por_hora WHERE id_clase = $1`, [
      idClase,
    ])) as Record<string, unknown>[];
    return rows[0];
  }

  /**
   * La clase ya registrada que coincide exactamente con la fila (alumno, tutor, inicio y fin) y
   * que nadie cobró. Se llama con el turno del alumno tomado, y la deja bloqueada: si mientras
   * tanto la anularon o la movieron, ya no aparece.
   */
  async tomarClaseCoincidente(manager: EntityManager, item: VentaClaseItem): Promise<number | undefined> {
    const rows = (await manager.query(
      `SELECT c.id_clase FROM servicios_educativos.clase_por_hora c
        WHERE c.id_estudiante = $1 AND c.id_tutor = $2 AND c.hora_llegada = $3::timestamp AND c.hora_salida = $4::timestamp
          AND c.estado_operativo <> 'ANULADA' AND lower(COALESCE(c.estado_registro, 'activo')) = 'activo'
          AND NOT EXISTS (SELECT 1 FROM contabilidad.fn_venta_de_la_misma_clase(0, $1, $2, $3::timestamp, $4::timestamp))
        ORDER BY c.id_clase LIMIT 1 FOR NO KEY UPDATE OF c`,
      [item.idEstudiante, item.idTutor, ...horarioDe(item)],
    )) as Array<{ id_clase: unknown }>;
    return rows[0] && Number(rows[0].id_clase);
  }

  async insertClaseCerrada(
    manager: EntityManager,
    item: VentaClaseItem,
    authUserId?: string,
  ): Promise<Record<string, unknown>> {
    const rows = (await manager.query(
      `INSERT INTO servicios_educativos.clase_por_hora
        (id_aula, id_estudiante, id_tutor, id_materia_tree, hora_llegada, hora_salida, motivo, modalidad, estado_operativo, estado_registro, id_usuario_creador)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'CERRADA', 'Activo', $9)
       RETURNING *`,
      [
        item.idAula,
        item.idEstudiante,
        item.idTutor,
        item.idMateriaTree,
        `${item.fecha}T${item.horaIngreso}`,
        `${item.fecha}T${item.horaSalida}`,
        item.motivoClase,
        toOptionalString(item.source.modalidad) || 'PRESENCIAL',
        authUserId || null,
      ],
    )) as Record<string, unknown>[];

    return rows[0];
  }

  async insertDetalleVentaClase(
    manager: EntityManager,
    idTransaccion: number,
    numeroLinea: number,
    item: VentaClaseItem,
    idCuentaIngreso: number,
    idClasePorHora: number | undefined,
    authUserId?: string,
  ): Promise<Record<string, unknown>> {
    const rows = (await manager.query(
      `INSERT INTO contabilidad.transaccion_detalle_venta
        (id_transaccion, numero_linea, id_cliente, id_producto_educativo, id_producto_tienda, id_curso_version, id_clase_por_hora,
         id_tienda, id_sucursal, id_cuenta_ingreso, descripcion, cantidad, precio_unitario, porcentaje_descuento,
         monto_descuento, monto_recargo, porcentaje_impuesto, monto_impuesto, moneda, observaciones, id_usuario_creador)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
       RETURNING *`,
      [
        idTransaccion,
        numeroLinea,
        item.idEstudiante || null,
        item.idProductoEducativo || null,
        item.idProductoTienda || null,
        item.idCursoVersion || null,
        idClasePorHora || null,
        item.idTienda || null,
        item.idSucursal || null,
        idCuentaIngreso,
        (item.materiaTexto || item.motivoClase || 'Clase pasada').slice(0, 300),
        item.cantidad,
        item.precioUnitario,
        item.porcentajeDescuento,
        item.montoDescuento,
        item.montoRecargo,
        0,
        0,
        item.moneda,
        item.observaciones || null,
        authUserId || null,
      ],
    )) as Record<string, unknown>[];

    return rows[0];
  }

  async insertTransaccionVenta(
    manager: EntityManager,
    idTransaccion: number,
    item: VentaClaseItem,
    detalleVenta: Record<string, unknown>,
    pagos: PagosClase & { idClasePorHora?: number },
    authUserId?: string,
  ): Promise<Record<string, unknown>> {
    const rows = (await manager.query(
      `INSERT INTO contabilidad.transaccion_venta
        (id_transaccion, fecha_venta, id_cliente, id_producto_educativo, id_producto_tienda, id_curso_version,
         id_clase_por_hora, id_tienda, id_sucursal, cantidad_total, precio_unitario_referencia,
         monto_subtotal, monto_descuento, monto_recargo, monto_impuesto, monto_total, moneda,
         monto_efectivo, monto_qr, monto_cxc, monto_paquete, observaciones, id_usuario_creador)
       VALUES ($1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10, $11,
               $12, $13, $14, 0, $15, $16,
               $17, $18, $19, $20, $21, $22)
       RETURNING *`,
      [
        idTransaccion,
        item.fecha,
        item.idEstudiante || null,
        item.idProductoEducativo || null,
        item.idProductoTienda || null,
        item.idCursoVersion || null,
        pagos.idClasePorHora || null,
        item.idTienda || null,
        item.idSucursal || null,
        toMoneyNumber(detalleVenta.cantidad),
        toMoneyNumber(detalleVenta.precio_unitario),
        toMoneyNumber(detalleVenta.monto_subtotal),
        toMoneyNumber(detalleVenta.monto_descuento),
        toMoneyNumber((detalleVenta as Record<string, unknown>).monto_recargo),
        toMoneyNumber(detalleVenta.monto_total),
        item.moneda,
        pagos.montoEfectivo,
        pagos.montoQr,
        pagos.montoCxc,
        pagos.montoPaquete,
        item.observaciones || null,
        authUserId || null,
      ],
    )) as Record<string, unknown>[];

    return rows[0];
  }

  async insertVentaClaseRegistro(
    manager: EntityManager,
    item: VentaClaseItem,
    result: ReferenciasRegistro,
    authUserId?: string,
  ): Promise<Record<string, unknown>> {
    const rows = (await manager.query(
      `INSERT INTO contabilidad.venta_clase_registro
        (fecha, hora_ingreso, hora_salida, id_estudiante, estudiante_texto, id_tutor, tutor_texto, id_aula,
         id_materia_tree, id_producto_educativo, id_curso_version, id_sucursal, id_tienda, motivo_clase,
         materia_texto, tema, subtema, monto_efectivo, monto_qr, monto_cxc, monto_paquete, monto_total,
         situacion_base, observaciones, id_clase_por_hora, id_transaccion, id_transaccion_venta, id_detalle_venta, estado_proceso,
         advertencias, payload_original, id_usuario_creador)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
               $9, $10, $11, $12, $13, $14,
               $15, $16, $17, $18, $19, $20, $21, $22,
               $23, $24, $25, $26, $27, $28, 'REGISTRADO',
               $29::jsonb, $30::jsonb, $31)
       RETURNING *`,
      [
        item.fecha,
        item.horaIngreso || null,
        item.horaSalida || null,
        item.idEstudiante || null,
        item.estudianteTexto || null,
        item.idTutor || null,
        item.tutorTexto || null,
        item.idAula || null,
        item.idMateriaTree || null,
        item.idProductoEducativo || null,
        item.idCursoVersion || null,
        item.idSucursal || null,
        item.idTienda || null,
        item.motivoClase || null,
        item.materiaTexto || null,
        item.tema || null,
        item.subtema || null,
        result.montoEfectivo,
        result.montoQr,
        result.montoCxc,
        result.montoPaquete,
        result.montoTotal,
        item.situacionBase,
        item.observaciones || null,
        result.idClasePorHora || null,
        result.idTransaccion,
        result.idTransaccion,
        result.idDetalleVenta,
        JSON.stringify(result.warnings),
        JSON.stringify(item.source),
        authUserId || null,
      ],
    )) as Record<string, unknown>[];

    return rows[0];
  }
}
