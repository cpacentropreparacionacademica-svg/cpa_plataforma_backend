import { RESOURCES } from '../../modules/resource-registry';

/**
 * Único catálogo de permisos del sistema.
 *
 * Un permiso existe si alguna ruta lo exige, y ninguna ruta exige uno que no esté aquí. Los
 * del CRUD salen del registro de recursos; el resto se declara abajo. La tabla
 * `seguridad.permiso` es una copia: `test/etapa2/catalogo.spec.ts` falla si se separan.
 */
export interface PermisoCatalogo {
  codigo: string;
  descripcion: string;
  modulo: string;
  /**
   * Presente en los permisos que solo alcanzan los registros de quien los tiene. Es el
   * permiso amplio equivalente: quien lo posee puede otorgar este, porque da menos.
   */
  propioDe?: string;
  /**
   * Permiso que habilita a otorgar este sin tenerlo. Solo para funciones que el dueño reservó
   * a un rol operativo y que administración asigna pero no ejerce.
   */
  loOtorga?: string;
}

const ACCION = { create: 'Crear', read: 'Ver', update: 'Editar' } as const;

/** Rutas con nombre propio, fuera del CRUD genérico. */
const ESPECIFICOS: Array<[codigo: string, descripcion: string, propioDe?: string]> = [
  ['ADMINISTRACION.EMPLEADO.REGISTRAR', 'Dar de alta a un empleado con su ficha laboral'],
  ['AUDITORIA.VER', 'Consultar el registro de auditoría'],
  ['CAJA.CARGO.CREAR', 'Cobrar algo fuera del catálogo y registrar deudas anteriores al sistema'],
  ['CAJA.CIERRES.REABRIR', 'Autorizar la reapertura de un cierre de caja (solo dirección)'],
  ['CAJA.CIERRES.REVISAR', 'Marcar como revisado un cierre de caja'],
  ['CAJA.CIERRES.VER', 'Ver los cierres de caja de todos'],
  ['CAJA.COBRO.REGISTRAR', 'Cobrar en caja y corregir o anular mis cobros antes de su revisión'],
  ['CAJA.COBRO.VER', 'Ver los cobros que registré', 'CONTABILIDAD.DECLARACION.READ'],
  ['CAJA.MI_CIERRE.CERRAR', 'Cerrar mi caja y declarar lo contado', 'CONTABILIDAD.VENTA_PRODUCTO.REGISTRAR'],
  ['CAJA.MIS_VENTAS.VER', 'Ver mis ventas y los cobros de mi caja', 'CONTABILIDAD.TRANSACCION_VENTA.READ'],
  ['CONTABILIDAD.CASTIGO.APROBAR', 'Aprobar que una deuda se dé por perdida (solo dirección)'],
  ['CONTABILIDAD.CASTIGO.PROPONER', 'Proponer que una deuda se dé por perdida'],
  ['CONTABILIDAD.BALANCE_COMPROBACION.READ', 'Ver el balance de comprobación'],
  ['CONTABILIDAD.BALANCE_GENERAL.READ', 'Ver el balance general'],
  ['CONTABILIDAD.COBRANZA.GESTIONAR', 'Anotar lo que se habló con un alumno que debe y ver ese historial'],
  [
    'CONTABILIDAD.CONCILIACION.GESTIONAR',
    'Subir extractos del banco, emparejar, registrar lo que falta y cerrar el mes conciliado',
  ],
  ['CONTABILIDAD.CONCILIACION.READ', 'Ver los extractos del banco y su conciliación'],
  ['CONTABILIDAD.CONCILIACION.REABRIR', 'Autorizar la reapertura de un mes conciliado (solo dirección)'],
  ['CONTABILIDAD.CUADRE.READ', 'Ver el cuadre de deudas, paquetes y tutores con el mayor'],
  ['CONTABILIDAD.DASHBOARD.READ', 'Ver el resumen contable'],
  ['CONTABILIDAD.DECLARACION.CONFIRMAR', 'Contar, confirmar u observar lo que declaran los tutores'],
  ['CONTABILIDAD.DECLARACION.READ', 'Ver lo que declaran los tutores y el efectivo que tienen'],
  ['CONTABILIDAD.DEUDA_ALUMNO.COBRAR', 'Cobrar la deuda de un alumno'],
  ['CONTABILIDAD.DEUDA_ALUMNO.READ', 'Ver las deudas y el estado de cuenta de los alumnos'],
  ['CONTABILIDAD.ESTADO_RESULTADOS.READ', 'Ver el estado de resultados'],
  ['CONTABILIDAD.GESTION.CERRAR', 'Cerrar una gestión contable y abrir la siguiente'],
  [
    'CONTABILIDAD.GESTION.GESTIONAR',
    'Crear la gestión, corregir la apertura, registrar ajustes y confirmar la lista de control',
  ],
  ['CONTABILIDAD.GESTION.READ', 'Ver la gestión contable, su apertura y su cierre'],
  ['CONTABILIDAD.GESTION.REABRIR', 'Autorizar la reapertura de una gestión cerrada (solo dirección)'],
  ['CONTABILIDAD.LIBRO_DIARIO.READ', 'Ver el libro diario'],
  ['CONTABILIDAD.LIBRO_MAYOR.READ', 'Ver el libro mayor'],
  ['CONTABILIDAD.LIQUIDACION.GESTIONAR', 'Preparar, aprobar y pagar la liquidación de un tutor'],
  ['CONTABILIDAD.PAQUETE.READ', 'Ver los paquetes de horas vendidos y su kardex'],
  ['CONTABILIDAD.PAQUETE.VENDER', 'Vender paquetes de horas y corregir sus propias ventas'],
  ['CONTABILIDAD.PERIODO.CERRAR', 'Cerrar un periodo contable'],
  ['CONTABILIDAD.PERIODO.CREATE', 'Abrir un periodo contable nuevo'],
  ['CONTABILIDAD.PERIODO.READ', 'Ver los periodos contables'],
  ['CONTABILIDAD.PERIODO.REABRIR', 'Autorizar la reapertura de un periodo cerrado (solo dirección)'],
  ['CONTABILIDAD.TRANSACCION.CON_MOVIMIENTOS', 'Registrar un asiento con sus movimientos'],
  ['CONTABILIDAD.TRANSACCION.REVERT', 'Anular un documento contable con su inverso'],
  ['CONTABILIDAD.VENTA_CLASE.REGISTRAR', 'Registrar el parte de clases con su venta'],
  ['CONTABILIDAD.VENTA_PRODUCTO.REGISTRAR', 'Registrar una venta de tienda'],
  ['INVENTARIO.CATALOGO_TIENDA.READ', 'Ver los productos de tienda con existencias'],
  ['PERSONAS.ESTUDIANTE.REGISTRAR', 'Dar de alta a un estudiante con su persona'],
  ['PERSONAS.SELECTOR.READ', 'Elegir de una lista viendo solo número y nombre'],
  ['PERSONAS.TUTOR.REGISTRAR', 'Dar de alta a un tutor con su persona'],
  ['PERSONAS.USUARIO.REGISTRAR', 'Crear el acceso de una persona'],
  ['REPORTERIA.CONTABILIDAD.READ', 'Exportar los movimientos contables'],
  ['SERVICIOS_EDUCATIVOS.CITA.CANCEL', 'Cancelar citas de cualquier tutor'],
  ['SERVICIOS_EDUCATIVOS.CITA.CREATE', 'Agendar citas de cualquier tutor'],
  ['SERVICIOS_EDUCATIVOS.CITA.DICTAR_POR_TUTOR', 'Iniciar o cerrar una clase en lugar del tutor, con motivo'],
  ['SERVICIOS_EDUCATIVOS.CITA.READ', 'Ver el calendario de todos'],
  ['SERVICIOS_EDUCATIVOS.CITA.REGISTRAR_PASADA', 'Registrar una clase que ya pasó, con motivo'],
  ['SERVICIOS_EDUCATIVOS.CITA.UPDATE', 'Mover y editar citas de cualquier tutor'],
  ['SERVICIOS_EDUCATIVOS.DESCUENTO.ACORDAR', 'Acordar el precio de un alumno al agendar'],
  ['SERVICIOS_EDUCATIVOS.DESCUENTO.AUTORIZAR', 'Autorizar el descuento de un alumno en una clase'],
  ['SERVICIOS_EDUCATIVOS.DISPONIBILIDAD.UPDATE', 'Editar disponibilidad y bloqueos de tutores y aulas'],
  ['SERVICIOS_EDUCATIVOS.FERIADO.UPDATE', 'Registrar feriados'],
  ['SISTEMA.USUARIOS.RESET_PASSWORD', 'Asignar una clave temporal a otra persona'],
  [
    'TUTORIA.ASISTENCIA.REGISTRAR',
    'Marcar asistencia en mis cursos',
    'SERVICIOS_EDUCATIVOS.ASISTENCIA_CLASE_CURSO.CREATE',
  ],
  ['TUTORIA.CITAS.CANCELAR', 'Cancelar mis citas', 'SERVICIOS_EDUCATIVOS.CITA.CANCEL'],
  ['TUTORIA.CITAS.CREAR', 'Agendar mis citas', 'SERVICIOS_EDUCATIVOS.CITA.CREATE'],
  ['TUTORIA.CITAS.DICTAR', 'Iniciar y cerrar mis citas', 'SERVICIOS_EDUCATIVOS.CITA.UPDATE'],
  ['TUTORIA.CITAS.EDITAR', 'Mover y editar mis citas', 'SERVICIOS_EDUCATIVOS.CITA.UPDATE'],
  ['TUTORIA.CITAS.VER', 'Ver mi calendario', 'SERVICIOS_EDUCATIVOS.CITA.READ'],
  ['TUTORIA.CLASES.CERRAR', 'Cerrar mis clases', 'SERVICIOS_EDUCATIVOS.CLASE_POR_HORA.UPDATE'],
  ['TUTORIA.CLASES.VER', 'Ver mis clases', 'SERVICIOS_EDUCATIVOS.CLASE_POR_HORA.READ'],
  [
    'TUTORIA.DISPONIBILIDAD.EDITAR',
    'Editar mi disponibilidad y mis bloqueos',
    'SERVICIOS_EDUCATIVOS.DISPONIBILIDAD.UPDATE',
  ],
  ['TUTORIA.EFECTIVO.VER', 'Ver el efectivo que debo entregar', 'CONTABILIDAD.DECLARACION.READ'],
  ['TUTORIA.ESTUDIANTES.VER', 'Ver a mis estudiantes', 'PERSONAS.PERSONA_ESTUDIANTE.READ'],
  ['TUTORIA.HORARIOS.VER', 'Ver mis cursos y horarios', 'SERVICIOS_EDUCATIVOS.HORARIOS.READ'],
  ['TUTORIA.PAGOS.VER', 'Ver mis pagos', 'CONTABILIDAD.PAGO_TUTOR.READ'],
];

/**
 * «Solo coordinación» dicta en lugar del tutor y registra lo que ya pasó. Administración puede nombrar a quien coordina,
 * aunque no tenga esa función.
 */
const LO_OTORGA: Record<string, string> = {
  'SERVICIOS_EDUCATIVOS.CITA.DICTAR_POR_TUTOR': 'SERVICIOS_EDUCATIVOS.CITA.UPDATE',
  'SERVICIOS_EDUCATIVOS.CITA.REGISTRAR_PASADA': 'SERVICIOS_EDUCATIVOS.CITA.UPDATE',
};

/** Los de seguridad no siguen el patrón MODULO.TABLA.ACCION. */
const DESCRIPCION_SISTEMA: Record<string, string> = {
  'SISTEMA.PERMISOS.GESTIONAR': 'Otorgar o negar permisos a roles y personas',
  'SISTEMA.PERMISOS.VER': 'Ver permisos y sus asignaciones',
  'SISTEMA.ROLES.GESTIONAR': 'Crear y editar roles',
  'SISTEMA.ROLES.VER': 'Ver roles',
  'SISTEMA.USUARIOS.ASIGNAR_ROL': 'Asignar roles a una persona',
  'SISTEMA.USUARIOS.VER': 'Ver los roles de cada persona',
};

function construir(): Map<string, PermisoCatalogo> {
  const catalogo = new Map<string, PermisoCatalogo>();
  for (const recurso of RESOURCES) {
    for (const accion of ['read', 'create', 'update'] as const) {
      const codigo = recurso.permissions?.[accion];
      if (!codigo || catalogo.has(codigo)) continue;
      const descripcion = DESCRIPCION_SISTEMA[codigo] ?? `${ACCION[accion]} ${recurso.entity.replaceAll('_', ' ')}`;
      catalogo.set(codigo, { codigo, descripcion, modulo: codigo.split('.')[0] });
    }
  }
  for (const [codigo, descripcion, propioDe] of ESPECIFICOS) {
    catalogo.set(codigo, { codigo, descripcion, modulo: codigo.split('.')[0], propioDe, loOtorga: LO_OTORGA[codigo] });
  }
  return catalogo;
}

export const PERMISOS: ReadonlyMap<string, PermisoCatalogo> = construir();

export const esPermisoPropio = (codigo: string): boolean => PERMISOS.get(codigo)?.propioDe !== undefined;

/** ¿Lo que alguien posee alcanza para dar este permiso? El amplio contiene al propio. */
export function cubre(poseidos: ReadonlySet<string>, codigo: string): boolean {
  if (poseidos.has(codigo)) return true;
  const permiso = PERMISOS.get(codigo);
  return [permiso?.propioDe, permiso?.loOtorga].some((amplio) => amplio !== undefined && poseidos.has(amplio));
}
