import type { RecursoPropio } from '../../common/propiedad/recurso-propio.service';

const hora = (columna: string) => `to_char(${columna}, 'YYYY-MM-DD"T"HH24:MI:SS')`;

/** Mi caja: lo que esta persona vendió en tienda. Una venta antigua sin autor no es de nadie. */
const VENTA = `contabilidad.transaccion t
    JOIN contabilidad.transaccion_venta v ON v.id_transaccion = t.id_transaccion`;
const ES_DE_CAJA = `t.sub_tipo_transaccion = 'VENTA_PRODUCTO_TIENDA'`;

export const MIS_VENTAS: RecursoPropio = {
  nombre: 'la venta',
  tabla: 'contabilidad.transaccion',
  desde: `${VENTA} LEFT JOIN infraestructura.tienda ti ON ti.id_tienda = v.id_tienda`,
  llave: 't.id_transaccion',
  titular: 'idPersona',
  pertenece: `t.id_usuario_creador = $1 AND ${ES_DE_CAJA}`,
  columnas: {
    id_venta: 't.id_transaccion',
    fecha: 'v.fecha_venta::text',
    registrada: hora('t.fecha_registro'),
    tienda: 'ti.nombre',
    detalle: 't.glosa',
    cantidad: 'v.cantidad_total',
    subtotal: 'v.monto_subtotal',
    descuento: 'v.monto_descuento',
    total: 'v.monto_total',
    efectivo: 'v.monto_efectivo',
    qr: 'v.monto_qr',
    moneda: 'v.moneda',
    observaciones: 'v.observaciones',
    estado: 'v.estado_documento',
    anulada: hora('v.fecha_anulacion'),
    motivo_anulacion: 'v.motivo_anulacion',
  },
  filtros: {
    desde: { sql: 'v.fecha_venta >= $?::date', tipo: 'fecha' },
    hasta: { sql: 'v.fecha_venta <= $?::date', tipo: 'fecha' },
    estado: { sql: 'v.estado_documento = UPPER($?::text)', tipo: 'texto' },
    id_tienda: { sql: 'v.id_tienda = $?::bigint', tipo: 'entero' },
  },
  busqueda: `CONCAT_WS(' ', t.id_transaccion, t.glosa, v.observaciones)`,
  orden: 't.fecha_registro DESC',
};

/**
 * Entradas y salidas de dinero de mi caja. La anulación la hace contabilidad, pero saca dinero
 * de esta caja: se ve aquí, con signo contrario y en su propia fecha.
 */
export const MIS_MOVIMIENTOS: RecursoPropio = {
  nombre: 'el movimiento',
  tabla: 'contabilidad.transaccion',
  desde: `(
    SELECT t.id_transaccion AS id, 'COBRO' AS tipo, t.id_transaccion AS id_venta, t.fecha_transaccion AS fecha,
           t.fecha_registro, t.glosa, v.monto_efectivo AS efectivo, v.monto_qr AS qr, v.moneda, t.id_usuario_creador AS cajero
      FROM ${VENTA} WHERE ${ES_DE_CAJA}
    UNION ALL
    SELECT r.id_transaccion, 'ANULACION', t.id_transaccion, r.fecha_transaccion,
           r.fecha_registro, r.glosa, -v.monto_efectivo, -v.monto_qr, v.moneda, t.id_usuario_creador
      FROM ${VENTA}
      JOIN contabilidad.transaccion r ON r.id_transaccion_revertida = t.id_transaccion
       AND LOWER(COALESCE(r.estado_registro, 'activo')) = 'activo'
     WHERE ${ES_DE_CAJA}) m`,
  llave: 'm.id',
  titular: 'idPersona',
  pertenece: 'm.cajero = $1',
  columnas: {
    id_movimiento: 'm.id',
    tipo: 'm.tipo',
    id_venta: 'm.id_venta',
    fecha: 'm.fecha::text',
    registrado: hora('m.fecha_registro'),
    detalle: 'm.glosa',
    efectivo: 'm.efectivo',
    qr: 'm.qr',
    total: 'm.efectivo + m.qr',
    moneda: 'm.moneda',
  },
  filtros: {
    desde: { sql: 'm.fecha >= $?::date', tipo: 'fecha' },
    hasta: { sql: 'm.fecha <= $?::date', tipo: 'fecha' },
    tipo: { sql: 'm.tipo = UPPER($?::text)', tipo: 'texto' },
  },
  busqueda: `CONCAT_WS(' ', m.id_venta, m.glosa)`,
  orden: 'm.fecha_registro DESC',
};
