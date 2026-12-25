/** Una fila del parte de clases, ya validada y con montos redondeados. */
export type VentaClaseBody = Record<string, unknown> & {
  fecha?: unknown;
  fecha_transaccion?: unknown;
  items?: unknown;
};

export interface VentaClaseItem {
  source: Record<string, unknown>;
  fecha: string;
  horaIngreso?: string;
  horaSalida?: string;
  idEstudiante?: number;
  estudianteTexto?: string;
  idTutor?: number;
  tutorTexto?: string;
  idAula?: number;
  idMateriaTree?: number;
  idProductoEducativo?: number;
  idProductoTienda?: number;
  idCursoVersion?: number;
  idSucursal?: number;
  idTienda?: number;
  idClasePorHora?: number;
  motivoClase?: string;
  materiaTexto?: string;
  tema?: string;
  subtema?: string;
  situacionBase: string;
  observaciones?: string;
  cantidad: number;
  precioUnitario: number;
  porcentajeDescuento: number;
  montoDescuento: number;
  montoRecargo: number;
  montoEfectivo: number;
  montoQr: number;
  montoCxc: number;
  montoPaquete: number;
  montoPagoDeclarado: number;
  moneda: string;
}

export interface PagosClase {
  montoEfectivo: number;
  montoQr: number;
  montoCxc: number;
  montoPaquete: number;
}

export interface ReferenciasRegistro extends PagosClase {
  idClasePorHora?: number;
  idTransaccion: number;
  idDetalleVenta: number;
  montoTotal: number;
  warnings: string[];
}
