import type { RecursoPropio } from '../../common/propiedad/recurso-propio.service';
import { COLUMNAS_CIERRE, DESDE_CIERRE, hora } from './cierre-caja.consulta';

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
  desde: 'contabilidad.v_movimiento_caja m',
  llave: 'm.id',
  titular: 'idPersona',
  pertenece: 'm.cajero = $1',
  columnas: {
    id_movimiento: 'm.id',
    tipo: 'm.tipo',
    id_venta: 'm.id_venta',
    /** Un paquete de horas en vez de una venta de tienda. */
    id_paquete: 'm.id_paquete_alumno',
    /** Un cobro de ventanilla. */
    id_cobro: 'm.id_cobro',
    fecha: 'm.fecha::text',
    registrado: hora('m.fecha_registro'),
    detalle: 'm.glosa',
    efectivo: 'm.efectivo',
    qr: 'm.qr',
    total: 'm.efectivo + m.qr',
    moneda: 'm.moneda',
    id_tienda: 'm.id_tienda',
    id_cierre: 'm.id_cierre',
    posterior_al_cierre: 'm.posterior',
  },
  filtros: {
    desde: { sql: 'm.fecha >= $?::date', tipo: 'fecha' },
    hasta: { sql: 'm.fecha <= $?::date', tipo: 'fecha' },
    tipo: { sql: 'm.tipo = UPPER($?::text)', tipo: 'texto' },
    id_tienda: { sql: 'm.id_tienda = $?::bigint', tipo: 'entero' },
  },
  busqueda: `CONCAT_WS(' ', m.id_venta, m.glosa)`,
  orden: 'm.fecha_registro DESC',
};

/** Los paquetes de horas que vendí y en qué van. El dinero lo confirma contabilidad. */
export const MIS_PAQUETES: RecursoPropio = {
  nombre: 'el paquete',
  tabla: 'contabilidad.paquete_alumno',
  desde: `contabilidad.paquete_alumno p JOIN persona.persona a ON a.id_persona = p.id_estudiante
    LEFT JOIN infraestructura.tienda ti ON ti.id_tienda = p.id_tienda`,
  llave: 'p.id_paquete_alumno',
  titular: 'idPersona',
  pertenece: 'p.id_usuario_creador = $1',
  columnas: {
    id: 'p.id_paquete_alumno::text',
    numero: 'p.numero',
    version_fila: 'p.version_registro',
    alumno: `CONCAT_WS(' ', a.nombres, a.apellidos)`,
    nombre: 'p.nombre',
    minutos: 'p.minutos',
    precio: 'p.precio',
    efectivo: 'p.efectivo',
    qr: 'p.qr',
    referencia_qr: 'p.referencia_qr',
    debe: 'p.debe',
    queda_a_favor: 'p.queda_a_favor',
    fecha: 'p.fecha_venta::text',
    vence: 'p.vence::text',
    estado: 'p.estado',
    motivo_observado: 'p.motivo_observado',
    /** El cobro de ventanilla que lo vendió: su dinero y su revisión están ahí. */
    cobro: `(SELECT json_build_object('id', cb.id_cobro::text, 'numero', cb.numero) FROM contabilidad.cobro_caja cb WHERE cb.id_cobro = p.id_cobro)`,
    con_horas_tomadas: '(p.reservados + p.usados + p.vencidos > 0)',
    id_tienda: 'p.id_tienda',
    tienda: 'ti.nombre',
  },
  filtros: {
    desde: { sql: 'p.fecha_venta >= $?::date', tipo: 'fecha' },
    hasta: { sql: 'p.fecha_venta <= $?::date', tipo: 'fecha' },
    estado: { sql: 'p.estado = UPPER($?::text)', tipo: 'texto' },
  },
  busqueda: `CONCAT_WS(' ', p.numero, p.nombre, a.nombres, a.apellidos)`,
  orden: 'p.fecha_registro DESC',
};

/** Los cierres de mi caja, también los que se reabrieron. */
export const MIS_CIERRES: RecursoPropio = {
  nombre: 'el cierre',
  tabla: 'contabilidad.cierre_caja',
  desde: DESDE_CIERRE,
  llave: 'c.id_cierre',
  titular: 'idPersona',
  pertenece: 'c.id_cajero = $1',
  columnas: COLUMNAS_CIERRE,
  filtros: {
    desde: { sql: 'c.fecha >= $?::date', tipo: 'fecha' },
    hasta: { sql: 'c.fecha <= $?::date', tipo: 'fecha' },
    estado: { sql: 'c.estado = UPPER($?::text)', tipo: 'texto' },
    id_tienda: { sql: 'c.id_tienda = $?::bigint', tipo: 'entero' },
  },
  orden: 'c.fecha DESC, c.id_cierre DESC',
};
