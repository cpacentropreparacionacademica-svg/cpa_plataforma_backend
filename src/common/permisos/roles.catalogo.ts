import { esPermisoPropio, PERMISOS } from './permisos.catalogo';
import { SOLO_DIRECCION } from './solo-direccion';

export type ClaseRol = 'OPERATIVO' | 'HEREDADO';

export interface RolCatalogo {
  codigo: string;
  nombre: string;
  descripcion: string;
  /** OPERATIVO: el que se ofrece al dar acceso. HEREDADO: se conserva para quien ya lo tiene. */
  clase: ClaseRol;
  permisos: readonly string[];
}

const SUFIJO = { V: 'READ', C: 'CREATE', E: 'UPDATE' } as const;

/** `crud('VCE', 'INVENTARIO.BIEN')` → ver, crear y editar ese recurso. */
function crud(acciones: string, ...recursos: string[]): string[] {
  return recursos.flatMap((recurso) =>
    [...acciones].map((letra) => `${recurso}.${SUFIJO[letra as keyof typeof SUFIJO]}`),
  );
}

/** Todos los recursos de un módulo: `modulo('VCE', 'INVENTARIO')`. */
function modulo(acciones: string, ...modulos: string[]): string[] {
  const sufijos = [...acciones].map((letra) => `.${SUFIJO[letra as keyof typeof SUFIJO]}`);
  return [...PERMISOS.keys()].filter(
    (codigo) => modulos.includes(codigo.split('.')[0]) && sufijos.some((sufijo) => codigo.endsWith(sufijo)),
  );
}

const unir = (...listas: string[][]): string[] => [...new Set(listas.flat())].sort();
const sin = (lista: string[], ...quitar: string[]) => lista.filter((codigo) => !quitar.includes(codigo));

const AMPLIOS = [...PERMISOS.keys()].filter((codigo) => !esPermisoPropio(codigo));
const LECTURA = AMPLIOS.filter((codigo) => /\.(READ|VER)$/.test(codigo));

const REPORTES_CONTABLES = [
  ...['BALANCE_COMPROBACION', 'BALANCE_GENERAL', 'DASHBOARD', 'ESTADO_RESULTADOS', 'LIBRO_DIARIO', 'LIBRO_MAYOR'].map(
    (reporte) => `CONTABILIDAD.${reporte}.READ`,
  ),
  'CONTABILIDAD.GESTION.READ',
  'CONTABILIDAD.PERIODO.READ',
  'REPORTERIA.CONTABILIDAD.READ',
];
const DOCUMENTOS_CONTABLES = [
  'CONTABILIDAD.TRANSACCION',
  'CONTABILIDAD.TRANSACCION_VENTA',
  'CONTABILIDAD.TRANSACCION_DETALLE_VENTA',
  'CONTABILIDAD.VENTA_CLASE_REGISTRO',
  'CONTABILIDAD.PAGO_TUTOR',
  'CONTABILIDAD.PAGO_TUTOR_DETALLE',
];
/** Lo que declaran los tutores, paquetes, deudas y su cuadre. Mover dinero es solo del contador. */
const COBRANZA = ['CUADRE', 'DECLARACION', 'DEUDA_ALUMNO', 'PAQUETE'].map((que) => `CONTABILIDAD.${que}.READ`);
/** Dejar algo por cobrar fuera del catálogo y anotar a quién se llamó. */
const SEGUIR_DEUDAS = ['CAJA.CARGO.CREAR', 'CONTABILIDAD.COBRANZA.GESTIONAR'];
/** Vender y ver lo vendido por uno mismo. Leer la contabilidad se agrega aparte a quien le toque. */
const CAJA = [
  'CAJA.COBRO.REGISTRAR',
  'CAJA.COBRO.VER',
  'CAJA.MI_CIERRE.CERRAR',
  'CAJA.MIS_VENTAS.VER',
  // El dinero lo confirma contabilidad.
  'CONTABILIDAD.PAQUETE.VENDER',
  'CONTABILIDAD.VENTA_PRODUCTO.REGISTRAR',
  // Con más de una tienda, la caja pregunta en cuál está.
  'INFRAESTRUCTURA.TIENDA.READ',
  'INVENTARIO.BIEN.READ',
  'INVENTARIO.CATALOGO_TIENDA.READ',
];
const USUARIOS = unir(crud('VCE', 'PERSONAS.PERSONA_USUARIO'), [
  'PERSONAS.USUARIO.REGISTRAR',
  'SISTEMA.PERMISOS.VER',
  'SISTEMA.ROLES.VER',
  'SISTEMA.USUARIOS.ASIGNAR_ROL',
  'SISTEMA.USUARIOS.RESET_PASSWORD',
  'SISTEMA.USUARIOS.VER',
]);

/** Precio, plazos y porcentajes: los fija administración. Coordinación los consulta. */
const CONDICIONES = crud(
  'CE',
  'SERVICIOS_EDUCATIVOS.AGENDA_REGLA',
  'SERVICIOS_EDUCATIVOS.MOTIVO_CANCELACION',
  'SERVICIOS_EDUCATIVOS.MOTIVO_REBAJA',
  'SERVICIOS_EDUCATIVOS.TARIFA_CLASE',
);
const DICTAR_POR_TUTOR = 'SERVICIOS_EDUCATIVOS.CITA.DICTAR_POR_TUTOR';
const REGISTRAR_PASADA = 'SERVICIOS_EDUCATIVOS.CITA.REGISTRAR_PASADA';

const GESTION_ACADEMICA = unir(
  sin(modulo('VCE', 'SERVICIOS_EDUCATIVOS'), ...CONDICIONES),
  ['SERVICIOS_EDUCATIVOS.CITA.CANCEL', 'SERVICIOS_EDUCATIVOS.DESCUENTO.ACORDAR'],
  crud('VCE', 'PERSONAS.PERSONA_ESTUDIANTE', 'PERSONAS.PERSONA_PADRE', 'PERSONAS.ESTUDIANTE_PADRE'),
  crud('VCE', 'PERSONAS.UNIDAD_EDUCATIVA'),
  crud('V', 'PERSONAS.PERSONA_TUTOR'),
  crud('V', 'INFRAESTRUCTURA.SUCURSAL', 'INFRAESTRUCTURA.EDIFICIO', 'INFRAESTRUCTURA.ESPACIO'),
  ['PERSONAS.ESTUDIANTE.REGISTRAR', 'PERSONAS.SELECTOR.READ'],
);

/** Lo único que coordinación hace y administración no: dictar en lugar del tutor y registrar clases pasadas. */
const COORDINACION = unir(GESTION_ACADEMICA, [DICTAR_POR_TUTOR, REGISTRAR_PASADA]);

const TUTOR = unir(
  [...PERMISOS.keys()].filter((codigo) => codigo.startsWith('TUTORIA.')),
  crud('V', 'SERVICIOS_EDUCATIVOS.MATERIA_TREE'),
);

const ADMINISTRACION = unir(
  GESTION_ACADEMICA,
  CONDICIONES,
  ['SERVICIOS_EDUCATIVOS.DESCUENTO.AUTORIZAR'],
  CAJA,
  SEGUIR_DEUDAS,
  USUARIOS,
  REPORTES_CONTABLES,
  COBRANZA,
  modulo('VCE', 'PERSONAS', 'INFRAESTRUCTURA', 'INVENTARIO'),
  sin(modulo('VCE', 'ADMINISTRACION'), ...crud('CE', 'ADMINISTRACION.EMPLEADO_REGISTRO_PAGO')),
  crud('VCE', 'CONTABILIDAD.ARCHIVO'),
  crud('V', 'CONTABILIDAD.CUENTA', 'DEUDA.DEUDA', 'DEUDA.PAGO', ...DOCUMENTOS_CONTABLES),
  ['ADMINISTRACION.EMPLEADO.REGISTRAR', 'CAJA.CIERRES.VER', 'PERSONAS.TUTOR.REGISTRAR'],
);

const deContabilidad = (codigo: string) => `CONTABILIDAD.${codigo}`;

/** Registra, confirma y cierra. No administra usuarios ni autoriza reabrir lo que cerró. */
const CONTADOR = unir(
  REPORTES_CONTABLES,
  sin(modulo('VCE', 'CONTABILIDAD', 'DEUDA'), ...crud('CE', 'CONTABILIDAD.TRANSACCION_VENTA')),
  // Nadie revisa su propia caja ni le da el check a lo que cobró: lo impide cada documento.
  ['CIERRES.REVISAR', 'CIERRES.VER', 'COBRO.REGISTRAR', 'COBRO.VER'].map((que) => `CAJA.${que}`),
  SEGUIR_DEUDAS,
  ['CASTIGO.PROPONER', 'CONCILIACION.GESTIONAR', 'CONCILIACION.READ', 'GESTION.CERRAR', 'GESTION.GESTIONAR'].map(
    deContabilidad,
  ),
  ['DECLARACION.CONFIRMAR', 'DEUDA_ALUMNO.COBRAR', 'LIQUIDACION.GESTIONAR', 'PAQUETE.VENDER'].map(deContabilidad),
  ['PERIODO.CERRAR', 'TRANSACCION.CON_MOVIMIENTOS', 'TRANSACCION.REVERT', 'VENTA_CLASE.REGISTRAR'].map(deContabilidad),
  ['PERSONAS.SELECTOR.READ', 'SISTEMA.PERMISOS.VER', 'SISTEMA.ROLES.VER'],
  crud('VCE', 'ADMINISTRACION.REGISTRO_BORRADOR'),
  crud('VC', 'ADMINISTRACION.EMPLEADO_REGISTRO_PAGO'),
  crud('V', 'ADMINISTRACION.EMPLEADO', 'ADMINISTRACION.EMPLEADO_POSICION_PAGO'),
  crud('V', 'INFRAESTRUCTURA.ESPACIO', 'INFRAESTRUCTURA.SUCURSAL', 'INVENTARIO.BIEN'),
  crud('V', 'PERSONAS.PERSONA', 'PERSONAS.PERSONA_TUTOR', 'PERSONAS.PROVEEDOR'),
  crud(
    'V',
    ...['CITA', 'CLASE_POR_HORA', 'CLASE_CURSO', 'CURSO_VERSION', 'HORARIOS', 'MATERIA_TREE', 'TARIFA_CLASE'].map(
      (tabla) => `SERVICIOS_EDUCATIVOS.${tabla}`,
    ),
    'SERVICIOS_EDUCATIVOS.PAQUETES_PRODUCTO_EDUCATIVO',
    'SERVICIOS_EDUCATIVOS.PRODUCTO_EDUCATIVO',
  ),
);

const ALMACEN = unir(modulo('VCE', 'INVENTARIO'), crud('V', 'CONTABILIDAD.CUENTA', 'PERSONAS.PROVEEDOR'));

const rol =
  (clase: ClaseRol) =>
  (codigo: string, nombre: string, descripcion: string, permisos: string[]): RolCatalogo => ({
    ...{ codigo, nombre, descripcion, clase },
    permisos: unir(permisos),
  });
const operativo = rol('OPERATIVO');
const heredado = rol('HEREDADO');

export const ROLES: readonly RolCatalogo[] = [
  operativo(
    'DIRECCION',
    'Dirección',
    'Ve todo, administra personas y accesos, consulta la auditoría y es quien autoriza reabrir un periodo o un cierre de caja. No registra asientos.',
    [...LECTURA, ...ADMINISTRACION, ...SOLO_DIRECCION, 'AUDITORIA.VER'],
  ),
  operativo(
    'ADMINISTRACION',
    'Administración',
    'Personas, accesos, horarios, inventario y tienda. Ve la contabilidad sin modificarla.',
    ADMINISTRACION,
  ),
  operativo('COORDINADOR_ACADEMICO', 'Coordinación', 'Estudiantes, cursos, clases y horarios de todos los tutores.', [
    ...COORDINACION,
    'CONTABILIDAD.COBRANZA.GESTIONAR',
  ]),
  operativo('TUTOR_DOCENTE', 'Tutor', 'Solo sus clases, horarios, estudiantes y pagos.', TUTOR),
  operativo(
    'CONTADOR',
    'Contador',
    'Registra y anula documentos contables, revisa los cierres de caja y cierra periodos. No administra usuarios ni reabre.',
    CONTADOR,
  ),
  operativo('CAJERO', 'Cajero', 'Vende en tienda, cierra su caja y ve solo sus propias ventas y cobros.', [
    ...CAJA,
    'PERSONAS.SELECTOR.READ',
  ]),
  operativo('AUDITOR_LECTURA', 'Auditor', 'Lee todo, incluida la auditoría. No modifica nada.', [
    ...LECTURA,
    'AUDITORIA.VER',
  ]),

  heredado('SUPER_ADMIN', 'Super administrador', 'Acceso total de la versión anterior.', [
    ...[...sin(AMPLIOS, ...SOLO_DIRECCION), 'CAJA.COBRO.VER'],
  ]),
  heredado('ADMIN_GENERAL', 'Administrador general', 'Acceso total de la versión anterior, sin auditoría.', [
    ...[...sin(AMPLIOS, ...SOLO_DIRECCION, 'AUDITORIA.VER'), 'CAJA.COBRO.VER'],
  ]),
  heredado('CONTADOR_GENERAL', 'Contador general', 'Contador que además vende en tienda.', [...CONTADOR, ...CAJA]),
  heredado('AUXILIAR_CONTABLE', 'Auxiliar contable', 'Consulta contable y registro de asientos.', [
    ...REPORTES_CONTABLES,
    ...sin(
      modulo('V', 'CONTABILIDAD'),
      'CONTABILIDAD.CONCILIACION.READ',
      'CONTABILIDAD.CONFIGURACION_CUENTA_OPERATIVA.READ',
    ),
    ...crud('C', 'CONTABILIDAD.ARCHIVO', 'CONTABILIDAD.ARCHIVO_TRANSACCION', 'CONTABILIDAD.ARCHIVOS_TRANSACCION'),
    ...crud('V', 'INVENTARIO.BIEN', 'PERSONAS.PROVEEDOR'),
    'CAJA.CIERRES.VER',
    'CONTABILIDAD.TRANSACCION.CON_MOVIMIENTOS',
    'PERSONAS.SELECTOR.READ',
  ]),
  heredado('REPORTERIA_CONTABLE', 'Reportería contable', 'Solo reportes contables.', REPORTES_CONTABLES),
  heredado('ENCARGADO_TIENDA', 'Encargado de tienda', 'Inventario, tienda y ventas.', [
    ...ALMACEN,
    ...CAJA,
    'CONTABILIDAD.TRANSACCION.READ',
    'PERSONAS.SELECTOR.READ',
    ...crud('VCE', 'INFRAESTRUCTURA.TIENDA'),
  ]),
  heredado('ALMACEN_INVENTARIO', 'Almacén e inventario', 'Productos, lotes y movimientos.', ALMACEN),
  heredado('DIRECTOR_ACADEMICO', 'Director académico', 'Coordinación, tutores y espacios.', [
    ...COORDINACION,
    ...crud('CE', 'PERSONAS.PERSONA_TUTOR'),
    ...crud('CE', 'INFRAESTRUCTURA.SUCURSAL', 'INFRAESTRUCTURA.EDIFICIO', 'INFRAESTRUCTURA.ESPACIO'),
    'PERSONAS.TUTOR.REGISTRAR',
  ]),
  heredado('RRHH_ADMIN', 'Recursos humanos', 'Personal, posiciones y sueldos.', [
    ...crud('VCE', 'ADMINISTRACION.DEPARTAMENTO', 'ADMINISTRACION.EMPLEADO', 'ADMINISTRACION.POSICION'),
    ...crud('VCE', 'ADMINISTRACION.EMPLEADO_POSICION_PAGO', 'ADMINISTRACION.EMPLEADO_REGISTRO_PAGO'),
    ...crud('VCE', 'PERSONAS.PERSONA'),
    'ADMINISTRACION.EMPLEADO.REGISTRAR',
  ]),
  heredado('LEGAL_SOCIETARIO', 'Legal societario', 'Títulos, titulares y dividendos.', [
    ...modulo('VCE', 'SOCIETARIO'),
    ...crud('VCE', 'PERSONAS.PERSONA'),
  ]),
  heredado('SOPORTE_TI', 'Soporte TI', 'Cuentas de usuario con igual o menor acceso que el suyo.', [
    ...crud('VE', 'PERSONAS.PERSONA_USUARIO'),
    'SISTEMA.PERMISOS.VER',
    'SISTEMA.ROLES.VER',
    'SISTEMA.USUARIOS.RESET_PASSWORD',
    'SISTEMA.USUARIOS.VER',
  ]),
  // Sin permisos a propósito: hoy no hay portal para ellos y un permiso amplio de lectura
  // les mostraría datos de otras familias. Se definirán con `propioDe`, como los del tutor.
  heredado('PADRE_PORTAL', 'Portal de padres', 'Reservado: todavía sin funciones.', []),
  heredado('ESTUDIANTE_PORTAL', 'Portal de estudiantes', 'Reservado: todavía sin funciones.', []),
];

export const ROL_TUTOR = 'TUTOR_DOCENTE';

/**
 * Separación de funciones. Ningún rol operativo junta las dos columnas de una misma fila;
 * si una persona recibe roles que las juntan, la asignación lo advierte.
 */
export const FUNCIONES_INCOMPATIBLES: ReadonlyArray<{ una: string[]; otra: string[]; aviso: string }> = [
  {
    una: ['CONTABILIDAD.PERIODO.REABRIR', 'CONTABILIDAD.GESTION.REABRIR', 'CONTABILIDAD.CONCILIACION.REABRIR'],
    otra: [
      'CONTABILIDAD.CONCILIACION.GESTIONAR',
      'CONTABILIDAD.PERIODO.CERRAR',
      'CONTABILIDAD.TRANSACCION.CON_MOVIMIENTOS',
      'CONTABILIDAD.GESTION.CERRAR',
      'CONTABILIDAD.GESTION.GESTIONAR',
    ],
    aviso: 'La misma persona podría reabrir un periodo, una gestión o una conciliación y registrar en ellos.',
  },
  {
    una: ['SISTEMA.USUARIOS.ASIGNAR_ROL', 'SISTEMA.PERMISOS.GESTIONAR', 'SISTEMA.ROLES.GESTIONAR'],
    otra: ['CONTABILIDAD.TRANSACCION.CON_MOVIMIENTOS', 'CONTABILIDAD.TRANSACCION.REVERT'],
    aviso: 'La misma persona podría dar accesos y registrar asientos.',
  },
  {
    una: ['TUTORIA.CLASES.CERRAR', 'TUTORIA.CITAS.DICTAR', DICTAR_POR_TUTOR, REGISTRAR_PASADA],
    otra: [
      'CONTABILIDAD.DECLARACION.CONFIRMAR',
      'CONTABILIDAD.LIQUIDACION.GESTIONAR',
      'CONTABILIDAD.VENTA_CLASE.REGISTRAR',
      'CONTABILIDAD.TRANSACCION.CON_MOVIMIENTOS',
    ],
    aviso: 'La misma persona podría dictar la clase y confirmar su cobro.',
  },
];

export function avisosDeSeparacion(permisos: ReadonlySet<string>): string[] {
  const tiene = (codigos: string[]) => codigos.some((codigo) => permisos.has(codigo));
  return FUNCIONES_INCOMPATIBLES.filter(({ una, otra }) => tiene(una) && tiene(otra)).map(({ aviso }) => aviso);
}
