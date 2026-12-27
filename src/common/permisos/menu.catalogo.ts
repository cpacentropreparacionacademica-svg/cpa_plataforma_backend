import { RESOURCES } from '../../modules/resource-registry';

export interface OpcionMenu {
  codigo: string;
  titulo: string;
  acciones: string[];
}
export interface AreaMenu {
  codigo: string;
  titulo: string;
  opciones: OpcionMenu[];
}

const AREAS: Array<[codigo: string, titulo: string]> = [
  ['tutor', 'Mi trabajo'],
  ['servicios_educativos', 'Clases y cursos'],
  ['personas', 'Personas'],
  ['inventario', 'Inventario y tienda'],
  ['contabilidad', 'Contabilidad'],
  ['deuda', 'Deudas'],
  ['administracion', 'Personal'],
  ['infraestructura', 'Sucursales y aulas'],
  ['societario', 'Sociedad'],
  ['reportes', 'Reportes'],
  ['seguridad', 'Accesos y auditoría'],
];

/** Recursos que se crean con un proceso propio y no con el alta genérica. */
const ALTA_PROPIA: Record<string, string> = {
  'administracion/empleado': 'ADMINISTRACION.EMPLEADO.REGISTRAR',
  'contabilidad/transaccion': 'CONTABILIDAD.TRANSACCION.CON_MOVIMIENTOS',
  'contabilidad/venta-clase-registro': 'CONTABILIDAD.VENTA_CLASE.REGISTRAR',
  'personas/estudiante': 'PERSONAS.ESTUDIANTE.REGISTRAR',
  'personas/tutor': 'PERSONAS.TUTOR.REGISTRAR',
  'personas/usuario': 'PERSONAS.USUARIO.REGISTRAR',
};

type Proceso = [area: string, codigo: string, titulo: string, acciones: Record<string, string>];

/** Pantallas que no son el listado de una tabla. La primera acción es la que permite entrar. */
const PROCESOS: Proceso[] = [
  [
    'tutor',
    'tutor/calendario',
    'Mi calendario',
    {
      ver: 'TUTORIA.CITAS.VER',
      crear: 'TUTORIA.CITAS.CREAR',
      editar: 'TUTORIA.CITAS.EDITAR',
      cancelar: 'TUTORIA.CITAS.CANCELAR',
      dictar: 'TUTORIA.CITAS.DICTAR',
      disponibilidad: 'TUTORIA.DISPONIBILIDAD.EDITAR',
    },
  ],
  ['tutor', 'tutor/clases', 'Mis clases', { ver: 'TUTORIA.CLASES.VER', cerrar: 'TUTORIA.CLASES.CERRAR' }],
  [
    'tutor',
    'tutor/clases-curso',
    'Mis clases de curso',
    { ver: 'TUTORIA.CLASES.VER', asistencia: 'TUTORIA.ASISTENCIA.REGISTRAR' },
  ],
  ['tutor', 'tutor/horarios', 'Mis horarios', { ver: 'TUTORIA.HORARIOS.VER' }],
  ['tutor', 'tutor/estudiantes', 'Mis estudiantes', { ver: 'TUTORIA.ESTUDIANTES.VER' }],
  ['tutor', 'tutor/pagos', 'Mis pagos', { ver: 'TUTORIA.PAGOS.VER' }],
  ['tutor', 'tutor/efectivo', 'Mi efectivo por entregar', { ver: 'TUTORIA.EFECTIVO.VER' }],
  [
    'servicios_educativos',
    'agenda/calendario',
    'Calendario',
    {
      ver: 'SERVICIOS_EDUCATIVOS.CITA.READ',
      crear: 'SERVICIOS_EDUCATIVOS.CITA.CREATE',
      editar: 'SERVICIOS_EDUCATIVOS.CITA.UPDATE',
      cancelar: 'SERVICIOS_EDUCATIVOS.CITA.CANCEL',
      dictar: 'SERVICIOS_EDUCATIVOS.CITA.DICTAR_POR_TUTOR',
      registrar_pasada: 'SERVICIOS_EDUCATIVOS.CITA.REGISTRAR_PASADA',
      descontar: 'SERVICIOS_EDUCATIVOS.DESCUENTO.ACORDAR',
      autorizar_descuento: 'SERVICIOS_EDUCATIVOS.DESCUENTO.AUTORIZAR',
      disponibilidad: 'SERVICIOS_EDUCATIVOS.DISPONIBILIDAD.UPDATE',
      feriados: 'SERVICIOS_EDUCATIVOS.FERIADO.UPDATE',
    },
  ],
  [
    'inventario',
    'caja/cobrar',
    'Cobrar',
    {
      cobrar: 'CAJA.COBRO.REGISTRAR',
      ver: 'CAJA.COBRO.VER',
      vender: 'CONTABILIDAD.VENTA_PRODUCTO.REGISTRAR',
      crear_cargo: 'CAJA.CARGO.CREAR',
    },
  ],
  ['inventario', 'caja', 'Caja de tienda', { ver: 'CONTABILIDAD.VENTA_PRODUCTO.REGISTRAR' }],
  ['inventario', 'caja/cierre', 'Cierre de caja', { ver: 'CAJA.MIS_VENTAS.VER', cerrar: 'CAJA.MI_CIERRE.CERRAR' }],
  ['inventario', 'caja/ventas', 'Mis ventas', { ver: 'CAJA.MIS_VENTAS.VER' }],
  [
    'inventario',
    'caja/paquetes',
    'Vender paquetes de horas',
    { vender: 'CONTABILIDAD.PAQUETE.VENDER', ver: 'CAJA.MIS_VENTAS.VER' },
  ],
  [
    'contabilidad',
    'contabilidad/por-revisar',
    'Por revisar',
    {
      ver: 'CONTABILIDAD.DECLARACION.READ',
      revisar: 'CONTABILIDAD.DECLARACION.CONFIRMAR',
      anular: 'CONTABILIDAD.TRANSACCION.REVERT',
      autorizar_rebaja: 'SERVICIOS_EDUCATIVOS.DESCUENTO.AUTORIZAR',
      aprobar_castigo: 'CONTABILIDAD.CASTIGO.APROBAR',
      revisar_cierre: 'CAJA.CIERRES.REVISAR',
    },
  ],
  [
    'contabilidad',
    'contabilidad/por-confirmar',
    'Por confirmar',
    {
      ver: 'CONTABILIDAD.DECLARACION.READ',
      confirmar: 'CONTABILIDAD.DECLARACION.CONFIRMAR',
      anular: 'CONTABILIDAD.TRANSACCION.REVERT',
    },
  ],
  [
    'contabilidad',
    'contabilidad/rendicion',
    'Efectivo de tutores',
    { ver: 'CONTABILIDAD.DECLARACION.READ', cobrar: 'CONTABILIDAD.DECLARACION.CONFIRMAR' },
  ],
  [
    'contabilidad',
    'contabilidad/paquetes',
    'Paquetes de horas',
    {
      ver: 'CONTABILIDAD.PAQUETE.READ',
      vender: 'CONTABILIDAD.PAQUETE.VENDER',
      confirmar: 'CONTABILIDAD.DECLARACION.CONFIRMAR',
      vencer: 'CONTABILIDAD.DECLARACION.CONFIRMAR',
      anular: 'CONTABILIDAD.TRANSACCION.REVERT',
    },
  ],
  [
    'contabilidad',
    'contabilidad/deudas',
    'Deudas de alumnos',
    {
      ver: 'CONTABILIDAD.DEUDA_ALUMNO.READ',
      cobrar: 'CONTABILIDAD.DEUDA_ALUMNO.COBRAR',
      rebajar: 'CAJA.COBRO.REGISTRAR',
      gestionar: 'CONTABILIDAD.COBRANZA.GESTIONAR',
      crear_cargo: 'CAJA.CARGO.CREAR',
      castigar: 'CONTABILIDAD.CASTIGO.PROPONER',
      aprobar_castigo: 'CONTABILIDAD.CASTIGO.APROBAR',
      devolver: 'CONTABILIDAD.TRANSACCION.REVERT',
      anular: 'CONTABILIDAD.TRANSACCION.REVERT',
    },
  ],
  [
    'contabilidad',
    'contabilidad/liquidaciones',
    'Pago a tutores',
    {
      ver: 'CONTABILIDAD.PAGO_TUTOR.READ',
      gestionar: 'CONTABILIDAD.LIQUIDACION.GESTIONAR',
      anular: 'CONTABILIDAD.TRANSACCION.REVERT',
    },
  ],
  ['contabilidad', 'contabilidad/cuadre', 'Cuadre de cobros', { ver: 'CONTABILIDAD.CUADRE.READ' }],
  ['contabilidad', 'parte-clases', 'Parte de clases', { ver: 'CONTABILIDAD.VENTA_CLASE.REGISTRAR' }],
  [
    'contabilidad',
    'cierres-caja',
    'Cierres de caja',
    { ver: 'CAJA.CIERRES.VER', revisar: 'CAJA.CIERRES.REVISAR', reabrir: 'CAJA.CIERRES.REABRIR' },
  ],
  [
    'contabilidad',
    'conciliacion',
    'Conciliación bancaria',
    {
      ver: 'CONTABILIDAD.CONCILIACION.READ',
      gestionar: 'CONTABILIDAD.CONCILIACION.GESTIONAR',
      reabrir: 'CONTABILIDAD.CONCILIACION.REABRIR',
    },
  ],
  [
    'contabilidad',
    'gestiones',
    'Gestiones contables',
    {
      ver: 'CONTABILIDAD.GESTION.READ',
      gestionar: 'CONTABILIDAD.GESTION.GESTIONAR',
      cerrar: 'CONTABILIDAD.GESTION.CERRAR',
      reabrir: 'CONTABILIDAD.GESTION.REABRIR',
    },
  ],
  [
    'contabilidad',
    'periodos',
    'Periodos contables',
    {
      ver: 'CONTABILIDAD.PERIODO.READ',
      crear: 'CONTABILIDAD.PERIODO.CREATE',
      cerrar: 'CONTABILIDAD.PERIODO.CERRAR',
      reabrir: 'CONTABILIDAD.PERIODO.REABRIR',
    },
  ],
  ['reportes', 'reportes/resumen', 'Resumen contable', { ver: 'CONTABILIDAD.DASHBOARD.READ' }],
  ['reportes', 'reportes/libro-diario', 'Libro diario', { ver: 'CONTABILIDAD.LIBRO_DIARIO.READ' }],
  ['reportes', 'reportes/libro-mayor', 'Libro mayor', { ver: 'CONTABILIDAD.LIBRO_MAYOR.READ' }],
  ['reportes', 'reportes/comprobacion', 'Balance de comprobación', { ver: 'CONTABILIDAD.BALANCE_COMPROBACION.READ' }],
  ['reportes', 'reportes/resultados', 'Estado de resultados', { ver: 'CONTABILIDAD.ESTADO_RESULTADOS.READ' }],
  ['reportes', 'reportes/balance', 'Balance general', { ver: 'CONTABILIDAD.BALANCE_GENERAL.READ' }],
  [
    'seguridad',
    'accesos',
    'Dar acceso',
    {
      ver: 'PERSONAS.USUARIO.REGISTRAR',
      roles: 'SISTEMA.USUARIOS.ASIGNAR_ROL',
      clave_temporal: 'SISTEMA.USUARIOS.RESET_PASSWORD',
    },
  ],
  ['seguridad', 'auditoria', 'Auditoría', { ver: 'AUDITORIA.VER' }],
];

const titulo = (entidad: string) => {
  const texto = entidad.replaceAll('_', ' ');
  return texto.charAt(0).toUpperCase() + texto.slice(1);
};

/** Solo lo que se puede usar: una opción sin permiso de entrada no aparece. */
export function construirMenu(permisos: ReadonlySet<string>, esTutor: boolean): AreaMenu[] {
  const opciones: Array<OpcionMenu & { area: string }> = [];
  const agregar = (area: string, codigo: string, nombre: string, acciones: Record<string, string | undefined>) => {
    const permitidas = Object.keys(acciones).filter((accion) => permisos.has(acciones[accion] ?? ''));
    if (permitidas[0] !== Object.keys(acciones)[0]) return;
    opciones.push({ area, codigo, titulo: nombre, acciones: permitidas });
  };

  for (const [area, codigo, nombre, acciones] of PROCESOS) {
    if (area !== 'tutor' || esTutor) agregar(area, codigo, nombre, acciones);
  }
  for (const recurso of RESOURCES) {
    const codigo = `${recurso.routeModule}/${recurso.routePath}`;
    agregar(recurso.routeModule, codigo, titulo(recurso.entity), {
      ver: recurso.permissions?.read,
      crear: ALTA_PROPIA[codigo] ?? recurso.permissions?.create,
      editar: recurso.permissions?.update,
    });
  }
  return AREAS.map(([codigo, nombre]) => ({
    codigo,
    titulo: nombre,
    opciones: opciones.filter(({ area }) => area === codigo).map(({ area: _area, ...opcion }) => opcion),
  })).filter((area) => area.opciones.length > 0);
}

const INICIO: Array<[rol: string, inicio: string]> = [
  ['DIRECCION', 'direccion'],
  ['ADMINISTRACION', 'administracion'],
  ['CONTADOR', 'contabilidad'],
  ['COORDINADOR_ACADEMICO', 'coordinacion'],
  ['TUTOR_DOCENTE', 'tutor'],
  ['CAJERO', 'caja'],
  ['AUDITOR_LECTURA', 'auditoria'],
];

/** Pantalla de llegada según el rol; con varios, manda el de más alcance. */
export function pantallaDeInicio(roles: string[], superUsuario: boolean): string {
  if (superUsuario) return 'direccion';
  return INICIO.find(([rol]) => roles.includes(rol))?.[1] ?? 'general';
}
