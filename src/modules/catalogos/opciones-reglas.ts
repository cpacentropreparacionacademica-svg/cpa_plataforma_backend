/** Regla entre campos: cuando `si` se cumple, estos campos cambian de comportamiento. */
export interface ReglaOpciones {
  si: { campo: string; valores: string[] };
  obligatorios?: string[];
  /** Deben ir vacíos (no enviarlos, o enviarlos como null). */
  prohibidos?: string[];
  /** Valores que debe tener el campo, normalmente casillas. */
  fijos?: Record<string, boolean>;
  /** Exactamente una de estas casillas debe estar marcada. */
  exactamenteUno?: string[];
  /** Opciones válidas del campo mientras se cumpla la condición. */
  opciones?: Record<string, string[]>;
  mensaje: string;
}

/**
 * Regla que además depende del día. Va en su propia lista: quien solo conoce `reglas` la
 * aplicaría también a las clases de hoy.
 */
export interface ReglaDeFecha {
  si: { campo: string; valores: string[] };
  /** Se cumple si la fecha de este campo es anterior a hoy, en La Paz. */
  anterior_a_hoy: string;
  obligatorios: string[];
  minimo: number;
  maximo: number;
  mensaje: string;
}

export const REGLAS_DE_FECHA: Record<string, ReglaDeFecha[]> = {
  'servicios_educativos.clase_por_hora': [
    {
      si: { campo: 'estado_operativo', valores: ['CERRADA'] },
      anterior_a_hoy: 'hora_llegada',
      obligatorios: ['atraso_motivo'],
      minimo: 3,
      maximo: 200,
      mensaje: 'Esta clase es de otro día: escribe por qué se cierra tarde.',
    },
  ],
};

const MERCADERIA_FLAGS = ['controla_inventario_loteable', 'controla_inventario_no_loteable'];
const SIN_INVENTARIO = { controla_inventario_loteable: false, controla_inventario_no_loteable: false };

/**
 * Restricciones de la base que relacionan varias columnas. No se pueden deducir leyendo un
 * CHECK, así que se declaran aquí; `test/opciones-contrato.spec.ts` comprueba cada una
 * contra la restricción real.
 */
export const REGLAS_POR_TABLA: Record<string, ReglaOpciones[]> = {
  'servicios_educativos.clase_por_hora': [
    {
      si: { campo: 'estado_operativo', valores: ['ABIERTA'] },
      prohibidos: ['hora_salida'],
      mensaje: 'Una clase abierta todavía no tiene hora de salida.',
    },
    {
      si: { campo: 'estado_operativo', valores: ['CERRADA', 'ANULADA'] },
      obligatorios: ['hora_salida'],
      mensaje: 'Una clase cerrada o anulada necesita hora de salida.',
    },
  ],
  'inventario.bien': [
    {
      si: { campo: 'tipo', valores: ['MERCADERIA'] },
      exactamenteUno: MERCADERIA_FLAGS,
      mensaje: 'Elige una sola forma de controlar el inventario: con lotes o sin lotes.',
    },
    {
      si: { campo: 'tipo', valores: ['ACTIVO_FIJO'] },
      obligatorios: ['valor_origen', 'vida_util_meses', 'metodo_depreciacion'],
      fijos: SIN_INVENTARIO,
      mensaje: 'Un activo fijo necesita valor de origen, vida útil y método de depreciación.',
    },
    {
      si: { campo: 'tipo', valores: ['SERVICIO'] },
      prohibidos: ['valor_origen', 'vida_util_meses', 'valor_residual', 'metodo_depreciacion', 'peso_kg', 'volumen_m3'],
      fijos: SIN_INVENTARIO,
      mensaje: 'Un servicio no lleva inventario, depreciación, peso ni volumen.',
    },
  ],
  'deuda.deuda': [
    {
      si: { campo: 'tipo_tasa', valores: ['COMPUESTA'] },
      obligatorios: ['capitalizacion'],
      mensaje: 'Con tasa compuesta indica cada cuánto se capitaliza.',
    },
    {
      si: { campo: 'tipo_tasa', valores: ['SIMPLE'] },
      prohibidos: ['capitalizacion'],
      mensaje: 'La tasa simple no se capitaliza.',
    },
  ],
  'administracion.empleado_posicion_pago': [
    {
      si: { campo: 'tipo_esquema_pago', valores: ['SUELDO'] },
      obligatorios: ['sueldo_mensual'],
      prohibidos: ['pago_por_hora', 'porcentaje_comision'],
      mensaje: 'El esquema de sueldo solo usa el sueldo mensual.',
    },
    {
      si: { campo: 'tipo_esquema_pago', valores: ['POR_HORA'] },
      obligatorios: ['pago_por_hora'],
      prohibidos: ['sueldo_mensual', 'porcentaje_comision'],
      mensaje: 'El esquema por hora solo usa el pago por hora.',
    },
    {
      si: { campo: 'tipo_esquema_pago', valores: ['COMISION'] },
      obligatorios: ['porcentaje_comision'],
      prohibidos: ['sueldo_mensual', 'pago_por_hora'],
      mensaje: 'El esquema de comisión solo usa el porcentaje.',
    },
    {
      si: { campo: 'tipo_esquema_pago', valores: ['MIXTO'] },
      obligatorios: ['porcentaje_comision'],
      mensaje: 'El esquema mixto combina el porcentaje con sueldo mensual o pago por hora.',
    },
  ],
  'contabilidad.grupo_cuenta': [
    {
      si: { campo: 'tipo', valores: ['BALANCE'] },
      opciones: { sub_tipo: ['ACTIVO', 'PASIVO', 'PATRIMONIO'] },
      mensaje: 'Un grupo de balance es de activo, pasivo o patrimonio.',
    },
    {
      si: { campo: 'tipo', valores: ['RESULTADOS'] },
      opciones: { sub_tipo: ['INGRESO', 'GASTO'] },
      mensaje: 'Un grupo de resultados es de ingreso o gasto.',
    },
    {
      si: { campo: 'sub_tipo', valores: ['ACTIVO', 'PASIVO'] },
      opciones: { sub_grupo: ['CORRIENTE', 'NO_CORRIENTE'] },
      mensaje: 'Activo y pasivo se separan en corriente y no corriente.',
    },
    {
      si: { campo: 'sub_tipo', valores: ['INGRESO', 'GASTO'] },
      opciones: { sub_grupo: ['ORDINARIO', 'EXTRAORDINARIO'] },
      mensaje: 'Ingresos y gastos se separan en ordinarios y extraordinarios.',
    },
    {
      si: { campo: 'sub_tipo', valores: ['PATRIMONIO'] },
      prohibidos: ['sub_grupo'],
      mensaje: 'El patrimonio no lleva subgrupo.',
    },
  ],
  'infraestructura.espacio': [
    {
      si: { campo: 'tipo', valores: ['AULA'] },
      obligatorios: ['tipo_aula'],
      prohibidos: ['categoria_sala'],
      mensaje: 'Un aula lleva tipo de aula, no categoría de sala.',
    },
    {
      si: { campo: 'tipo', valores: ['SALA'] },
      obligatorios: ['categoria_sala'],
      prohibidos: ['tipo_aula'],
      mensaje: 'Una sala lleva categoría de sala, no tipo de aula.',
    },
  ],
  'persona.persona_estudiante': [
    {
      si: { campo: 'tipo', valores: ['COLEGIAL'] },
      obligatorios: ['nivel_actual', 'curso_actual', 'turno_actual'],
      prohibidos: ['carrera', 'anio_ingreso'],
      mensaje: 'Un colegial lleva nivel, curso y turno.',
    },
    {
      si: { campo: 'tipo', valores: ['UNIVERSITARIO'] },
      obligatorios: ['carrera', 'anio_ingreso'],
      prohibidos: ['nivel_actual', 'curso_actual', 'turno_actual'],
      mensaje: 'Un universitario lleva carrera y año de ingreso.',
    },
  ],
  'persona.persona_tutor': [
    {
      si: { campo: 'tipo_estudiante_especialidad', valores: ['COLEGIAL'] },
      obligatorios: ['nivel_estudiante_especialidad'],
      mensaje: 'Indica el nivel escolar en el que se especializa.',
    },
    {
      si: { campo: 'tipo_estudiante_especialidad', valores: ['UNIVERSITARIO'] },
      prohibidos: ['nivel_estudiante_especialidad'],
      mensaje: 'La especialidad universitaria no lleva nivel escolar.',
    },
  ],
};

/** Valores que existen en la base pero solo los usa el sistema. */
export const OPCIONES_DEL_SISTEMA: Record<string, string[]> = {
  'inventario.movimiento_detalle.tipo_movimiento': ['VENTA'],
  'contabilidad.transaccion_venta.estado_documento': ['CONTABILIZADO', 'ANULADO'],
  'administracion.empleado_registro_pago.estado_pago': ['PAGADO', 'ANULADO'],
};
