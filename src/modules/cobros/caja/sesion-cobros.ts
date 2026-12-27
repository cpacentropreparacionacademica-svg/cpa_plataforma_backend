import type { DataSource } from 'typeorm';
import { leerCuentaDeAcceso } from '../../../common/permisos/permisos-efectivos';
import type { AuthUser } from '../../../common/types/auth-user.type';

/** Quién cobra o revisa en ventanilla, y hasta dónde llega. */
export interface SesionCobros {
  idPersona: string;
  /** Cierra una caja: lo que cobre entra en ella. */
  tieneCaja: boolean;
  cobra: boolean;
  /** Cobra algo fuera del catálogo o registra una deuda anterior. */
  creaCargos: boolean;
  /** Ve los de todos. Sin esto, solo los que cobró. */
  veTodos: boolean;
  revisa: boolean;
  /** Revierte lo que ya está en los libros. */
  revierte: boolean;
  autorizaRebajas: boolean;
  proponeCastigos: boolean;
  apruebaCastigos: boolean;
  revisaCajas: boolean;
}

export async function sesionDeCobros(dataSource: DataSource, usuario: AuthUser | undefined): Promise<SesionCobros> {
  const idPersona = String(usuario?.idPersona);
  const { permisos, superUsuario } = await leerCuentaDeAcceso(dataSource, idPersona);
  const todo = superUsuario || usuario?.es_super_usuario === true;
  const puede = (permiso: string) => todo || permisos.has(permiso);
  return {
    idPersona,
    tieneCaja: permisos.has('CAJA.MI_CIERRE.CERRAR'),
    cobra: puede('CAJA.COBRO.REGISTRAR'),
    creaCargos: puede('CAJA.CARGO.CREAR'),
    veTodos: puede('CONTABILIDAD.DECLARACION.READ'),
    revisa: puede('CONTABILIDAD.DECLARACION.CONFIRMAR'),
    revierte: puede('CONTABILIDAD.TRANSACCION.REVERT'),
    autorizaRebajas: puede('SERVICIOS_EDUCATIVOS.DESCUENTO.AUTORIZAR'),
    proponeCastigos: puede('CONTABILIDAD.CASTIGO.PROPONER'),
    apruebaCastigos: puede('CONTABILIDAD.CASTIGO.APROBAR'),
    revisaCajas: puede('CAJA.CIERRES.REVISAR'),
  };
}
