/** Referencias de negocio que un asiento puede llevar en su cabecera. */
export const COLUMNAS_CABECERA = [
  'tipo_transaccion',
  'fecha_transaccion',
  'sub_tipo_transaccion',
  'glosa',
  'id_centro_costo_mapa',
  'id_bien',
  'id_movimiento_detalle',
  'id_deuda',
  'id_pago_deuda',
  'id_empleado',
  'id_empleado_pago',
  'id_departamento',
  'id_clase_por_hora',
  'id_producto_educativo',
  'id_curso_version',
  'id_sucursal',
  'id_tienda',
  'id_proveedor',
  'id_dividendo_pago',
  'id_emision_titulo',
  'id_cliente',
  'id_pago_tutor',
] as const;

/**
 * Columnas de reversión: las fija el servidor al revertir un asiento.
 * Nunca se aceptan desde el payload del cliente, para que no se pueda declarar
 * un asiento cualquiera como reversión de otro.
 */
export const COLUMNAS_REVERSION = [
  'id_transaccion_revertida',
  'motivo_reversion',
  'fecha_reversion',
  'id_usuario_reversion',
] as const;

export type Fila = Record<string, unknown>;

export interface AnularBody {
  motivo?: unknown;
  glosa?: unknown;
  fecha_transaccion?: unknown;
  /**
   * Sin enviar: se anulan solo las clases que creó el parte junto con la venta.
   * `true`: también la clase que ya existía. `false`: ninguna.
   */
  anular_clase?: unknown;
  /** De qué caja sale lo que se devuelve en efectivo, o por qué no salió de una. */
  caja?: unknown;
  fuera_de_caja?: unknown;
  /** Lo pagado por QR queda a favor del alumno en vez de soltarse. */
  qr_a_favor?: unknown;
}
