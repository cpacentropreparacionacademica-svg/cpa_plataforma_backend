import { MENSAJES_DE_COMPRAS } from './database-error-mensajes-compras';
/**
 * Mensajes para las restricciones que una persona puede provocar desde la pantalla.
 *
 * Los que no están aquí reciben un mensaje general con el campo afectado. Nunca se
 * muestra el nombre de la restricción.
 */
export interface MensajeRestriccion {
  message?: string;
  code?: string;
  status?: 403 | 409 | 422;
  field?: string;
  fields?: string[];
}

export const MENSAJES_RESTRICCION: Record<string, MensajeRestriccion> = {
  ...MENSAJES_DE_COMPRAS,
  // Reglas que ya redactan su propio mensaje en la base: solo se clasifican.
  ck_declaraciones_pendientes: { code: 'DECLARACIONES_PENDIENTES', status: 409, field: 'motivo_pendientes' },
  ck_periodo_abierto: { code: 'PERIODO_CERRADO', status: 409, field: 'fecha_transaccion' },
  ck_documento_contabilizado: { code: 'DOCUMENTO_CONTABILIZADO', status: 409 },
  ck_movimiento_cuenta_activa: { code: 'CUENTA_INACTIVA', status: 422, field: 'id_cuenta' },
  ck_stock_no_negativo: { code: 'STOCK_INSUFICIENTE', status: 409, field: 'cantidad' },
  ck_movimiento_sentido: { code: 'REGLA_NO_CUMPLIDA', status: 422, field: 'tipo_movimiento' },
  ck_lote_con_existencias: { code: 'EN_USO', status: 409, field: 'estado_registro' },
  ck_lote_de_otro_producto: { code: 'REGLA_NO_CUMPLIDA', status: 422, field: 'id_lote' },
  ck_lote_inactivo: { code: 'REGLA_NO_CUMPLIDA', status: 422, field: 'id_lote' },
  ck_bien_con_existencias: { code: 'EN_USO', status: 409, field: 'metodo_valuacion' },
  ck_clase_cobrada: { code: 'CLASE_YA_COBRADA', status: 409, field: 'estado_operativo' },
  ck_cuenta_operativa_tipo: { code: 'REGLA_NO_CUMPLIDA', status: 422, field: 'id_cuenta' },
  ck_saldo_paquete: { code: 'SALDO_PAQUETE_INSUFICIENTE', status: 422, field: 'monto_paquete' },
  ux_venta_vigente_por_clase: { code: 'CLASE_YA_COBRADA', status: 409, field: 'id_clase_por_hora' },

  // Cobros
  ck_auxiliar_derivado: { code: 'DOCUMENTO_CONTABILIZADO', status: 409 },
  ck_titular_estable: { code: 'DOCUMENTO_CONTABILIZADO', status: 409 },
  ck_auxiliar_paquete: { code: 'AUXILIAR_NO_CUADRA', status: 409 },
  ck_clase_sin_declaracion: { code: 'TRANSICION_NO_PERMITIDA', status: 409 },
  ck_declaracion_motivo_diferencia: { code: 'DATO_OBLIGATORIO', status: 422, field: 'motivo_diferencia' },
  ck_declaracion_qr: { code: 'QR_NO_COINCIDE', status: 422, field: 'qr_recibido' },
  ck_declaracion_rebaja: { code: 'REBAJA_POR_AUTORIZAR', status: 409 },
  ck_declaracion_transicion: { code: 'TRANSICION_NO_PERMITIDA', status: 409 },
  ck_historial_inmutable: { code: 'DOCUMENTO_CONTABILIZADO', status: 409 },
  ck_liquidacion_cerrada: { code: 'TRANSICION_NO_PERMITIDA', status: 409 },
  ck_liquidacion_cuadra: { code: 'AUXILIAR_NO_CUADRA', status: 409 },
  ck_paquete_separacion: { code: 'SEPARACION_DE_FUNCIONES', status: 403 },
  ck_paquete_transicion: { code: 'TRANSICION_NO_PERMITIDA', status: 409 },
  ck_pago_qr_alcanza: { code: 'QR_EXCEDE_DISPONIBLE', status: 409, field: 'qr' },
  ck_saldo_a_favor: { code: 'SALDO_A_FAVOR_INSUFICIENTE', status: 422, field: 'saldo_a_favor' },
  ck_paquete_en_uso: { code: 'PAQUETE_USADO', status: 409 },
  ck_paquete_minutos: {
    message: 'Al paquete no le quedan tantos minutos. Actualiza la pantalla.',
    code: 'SALDO_PAQUETE_INSUFICIENTE',
    status: 422,
    field: 'minutos_paquete',
  },
  ck_partida_con_cobros: { code: 'DOCUMENTO_CON_COBROS', status: 409 },
  ux_declaracion_por_cita: {
    message: 'Esta clase ya tiene su declaración de cobro.',
    code: 'TRANSICION_NO_PERMITIDA',
    status: 409,
  },
  ux_pago_tutor_detalle_cita: {
    message: 'Una de las clases ya está en otra liquidación.',
    code: 'CLASE_EN_PLANILLA',
    status: 409,
  },
  ux_pago_tutor_detalle_clase: {
    message: 'Una de las clases ya está en otra liquidación.',
    code: 'CLASE_EN_PLANILLA',
    status: 409,
  },

  // Agenda
  ex_agenda_ocupacion: {
    message: 'El tutor, el aula o un alumno ya tienen otra clase en ese horario.',
    code: 'CHOQUE_DE_AGENDA',
    status: 409,
  },
  ck_agenda_bloqueo: { code: 'CHOQUE_DE_AGENDA', status: 409 },
  ck_agenda_externa: { code: 'CHOQUE_DE_AGENDA', status: 409 },
  ck_clase_en_agenda: { code: 'CLASE_DE_LA_AGENDA', status: 409, field: 'hora_llegada' },
  ck_clase_minutos_repetidos: { code: 'CHOQUE_DE_AGENDA', status: 409, field: 'hora_llegada' },
  ck_clase_cobrada_cambio: { code: 'CLASE_YA_COBRADA', status: 409, field: 'hora_llegada' },
  ck_venta_clase_de_cita: { code: 'CLASE_DE_LA_AGENDA', status: 409, field: 'id_clase_por_hora' },
  ck_agenda_regla_primera: { code: 'REGLA_NO_CUMPLIDA', status: 422, field: 'vigente_desde' },
  ck_cita_transicion: { code: 'TRANSICION_NO_PERMITIDA', status: 409 },
  ck_cita_historial: { code: 'TRANSICION_NO_PERMITIDA', status: 409 },
  ck_clase_atraso_motivo: { code: 'DATO_OBLIGATORIO', status: 422, field: 'atraso_motivo' },
  ck_clase_con_cita: { code: 'CLASE_DE_LA_AGENDA', status: 409, field: 'id_clase' },
  ex_tutor_disponibilidad: {
    message: 'Dos tramos del mismo día se cruzan.',
    code: 'TRAMOS_SE_CRUZAN',
    status: 422,
    field: 'tramos',
  },
  uq_feriado_fecha: { message: 'Ya hay un feriado en esa fecha.', code: 'DUPLICADO', status: 409, field: 'fecha' },
  uq_agenda_regla_vigencia: {
    message: 'Ya hay reglas que empiezan en esa fecha. Edítalas o elige otra.',
    field: 'vigente_desde',
  },
  uq_tarifa_clase_vigencia: {
    message: 'Ya hay una tarifa igual que empieza en esa fecha. Edítala o elige otra.',
    field: 'vigente_desde',
  },
  ck_tarifa_clase_alcance: {
    message: 'Una tarifa es general, de una materia, de un tutor o de un estudiante: elige solo uno.',
    fields: ['id_materia_tree', 'id_tutor', 'id_estudiante'],
  },
  ck_tarifa_clase_precio: { message: 'El precio por hora no puede ser negativo.', field: 'precio_hora' },
  ck_tarifa_clase_vigencia: { message: 'La vigencia termina antes de empezar.', field: 'vigente_hasta' },
  uq_pago_tutor_general_vigencia: {
    message: 'Ya hay un pago general que empieza en esa fecha. Edítalo o elige otra.',
    field: 'vigente_desde',
  },
  ck_pago_tutor_general_monto: { message: 'El pago por hora no puede ser negativo.', field: 'pago_hora' },
  ck_pago_tutor_general_vigencia: { message: 'La vigencia termina antes de empezar.', field: 'vigente_hasta' },
  ck_pago_tutor_general_primero: { code: 'REGLA_NO_CUMPLIDA', status: 422, field: 'vigente_desde' },
  ux_venta_vigente_por_horario: { code: 'CLASE_YA_COBRADA', status: 409, field: 'hora_ingreso' },
  ck_clase_cobrada_horario: { code: 'CLASE_YA_COBRADA', status: 409, field: 'hora_llegada' },
  ck_clase_repetida: { code: 'CLASE_YA_REGISTRADA', status: 409, field: 'hora_llegada' },
  ck_clase_vigente: { code: 'CONFLICTO', status: 409, field: 'id_clase_por_hora' },
  ck_clase_en_aula: { code: 'REGLA_NO_CUMPLIDA', status: 422, field: 'id_aula' },

  // Clases
  clase_por_hora_motivo_check: { message: 'El motivo de la clase no está en la lista permitida.', field: 'motivo' },
  ck_cph_estado_vs_horas: {
    message:
      'Una clase abierta no lleva hora de salida; una clase cerrada o anulada sí la necesita. Revisa el estado y la hora de salida.',
    fields: ['hora_salida', 'estado_operativo'],
  },
  ck_cph_horas_validas: {
    message: 'La hora de salida debe ser posterior a la hora de llegada.',
    fields: ['hora_salida', 'hora_llegada'],
  },
  ux_cph_tutor_abierta_dia: {
    message: 'El tutor ya tiene una clase abierta ese día. Ciérrala antes de iniciar otra.',
    field: 'id_tutor',
    code: 'CONFLICTO',
  },

  // Productos y activos
  ck_bien_activo_fijo_dep: {
    message: 'Un activo fijo necesita valor de origen, vida útil en meses y método de depreciación.',
    fields: ['valor_origen', 'vida_util_meses', 'metodo_depreciacion'],
  },
  ck_bien_flags_xor: {
    message:
      'La mercadería debe controlar inventario de una sola forma: con lotes o sin lotes. Los activos fijos y servicios no controlan inventario.',
    fields: ['controla_inventario_loteable', 'controla_inventario_no_loteable'],
  },
  ck_bien_servicio_no_dep_no_inv: {
    message: 'Un servicio no lleva inventario, depreciación, peso ni volumen. Deja vacíos esos campos.',
    fields: ['valor_origen', 'vida_util_meses', 'valor_residual', 'metodo_depreciacion', 'peso_kg', 'volumen_m3'],
  },
  chk_lote_fechas: {
    message: 'Las fechas del lote no tienen sentido: fabricación, compra y vencimiento deben ir en ese orden.',
    fields: ['fecha_fabricacion', 'fecha_compra', 'fecha_vencimiento'],
  },
  ck_traspaso_espacios_distintos: {
    message: 'Un traspaso va de un espacio a otro: elige espacios distintos de salida y de entrada.',
    fields: ['id_espacio_entrada', 'id_espacio_salida'],
  },
  ck_cantidad_pos: { message: 'La cantidad debe ser mayor que cero.', field: 'cantidad' },

  // Deuda, espacios y personas
  chk_capitalizacion_vs_tipo_tasa: {
    message: 'La capitalización se indica solo cuando la tasa es COMPUESTA; con tasa SIMPLE debe quedar vacía.',
    field: 'capitalizacion',
  },
  ck_espacio_coherencia_tipo: {
    message: 'Un aula lleva tipo de aula y una sala lleva categoría de sala, no ambas.',
    fields: ['tipo_aula', 'categoria_sala'],
  },
  chk_tipo_colegial: {
    message: 'Un colegial lleva nivel, curso y turno; un universitario, carrera y año de ingreso. No se mezclan.',
    fields: ['nivel_actual', 'curso_actual', 'turno_actual', 'carrera', 'anio_ingreso'],
  },
  chk_tipo_vs_nivel: {
    message: 'El nivel de especialidad se indica solo para tutores de colegiales.',
    field: 'nivel_estudiante_especialidad',
  },
  // Conciliación bancaria (085)
  ck_conciliacion_cerrada: { code: 'CONCILIACION_CERRADA', status: 409 },
  ck_conciliacion_rastro: { code: 'DOCUMENTO_CONTABILIZADO', status: 409 },
  ck_conciliacion_ajena: { code: 'MOVIMIENTO_AJENO', status: 422 },
  ck_conciliacion_en_orden: { code: 'MESES_EN_ORDEN', status: 409, field: 'mes' },
  ck_conciliacion_cuadra: { code: 'CONCILIACION_NO_CUADRA', status: 409 },
  ck_conciliacion_pendientes: { code: 'FALTA_MOTIVO', status: 422, field: 'motivo_pendientes' },
  ck_cuenta_del_banco: { code: 'REGLA_NO_CUMPLIDA', status: 422, field: 'cuentas' },
  ck_cuenta_del_banco_en_uso: { code: 'EN_USO', status: 409, field: 'cuentas' },
  ck_extracto_en_uso: { code: 'EXTRACTO_EN_USO', status: 409 },
  ck_grupo_cuadra: { code: 'NO_SUMAN_LO_MISMO', status: 422, field: 'grupos' },
  ux_conciliado_banco: {
    message: 'Alguno de esos movimientos del banco ya está conciliado. Vuelve a cargar la lista.',
    code: 'YA_CONCILIADO',
    status: 409,
  },
  ux_conciliado_libro: {
    message: 'Alguno de esos movimientos del libro ya está conciliado. Vuelve a cargar la lista.',
    code: 'YA_CONCILIADO',
    status: 409,
  },
  ux_cuenta_bancaria_nombre: {
    message: 'Ya hay una cuenta bancaria con ese nombre.',
    code: 'YA_EXISTE',
    status: 409,
    field: 'nombre',
  },
  ux_conciliacion_regla: { message: 'Ya hay una regla igual.', code: 'YA_EXISTE', status: 409, field: 'patron' },
  // Gestión contable (080): el mensaje también lo escribe la base.
  ck_asiento_de_gestion: { code: 'ASIENTO_DE_GESTION', status: 409 },
  ck_meses_en_orden: { code: 'MESES_EN_ORDEN', status: 409 },
  ck_mes_de_gestion: { code: 'EN_USO', status: 409 },
  ck_gestion_cerrada: { code: 'GESTION_CERRADA', status: 409 },
  ck_gestion_clases_abiertas: { code: 'CLASES_ABIERTAS', status: 409 },
  ck_gestion_anterior: { code: 'GESTION_ANTERIOR_ABIERTA', status: 409 },
  ck_gestion_posterior: { code: 'GESTION_POSTERIOR_CERRADA', status: 409 },
  ck_gestion_fechas_fijas: { code: 'FECHAS_DEFINITIVAS', status: 409, field: 'fecha_inicio' },
  ck_gestion_contigua: { code: 'REGLA_NO_CUMPLIDA', status: 422, field: 'fecha_inicio' },
  ck_gestion_fechas: {
    message: 'La gestión va del primer día de un mes al último de otro, y dura hasta 12 meses.',
    fields: ['fecha_inicio', 'fecha_fin'],
  },
  ux_gestion_anio: { message: 'Ya existe una gestión que termina ese año.', field: 'fecha_fin' },
  ck_reabre_otra_persona: {
    message: 'Quien cerró no puede reabrir: tiene que hacerlo otra persona.',
    code: 'SEPARACION_DE_FUNCIONES',
    status: 403,
  },

  // Personal
  ck_empleado_fechas: {
    message: 'La fecha de salida no puede ser anterior a la fecha de ingreso.',
    field: 'fecha_salida',
  },
  ck_esquema_pago_valores: {
    message:
      'Los importes no corresponden al esquema de pago: SUELDO usa sueldo mensual; POR_HORA, pago por hora; COMISION, porcentaje; MIXTO, sueldo o pago por hora más porcentaje.',
    fields: ['sueldo_mensual', 'pago_por_hora', 'porcentaje_comision'],
  },
  ck_periodo_vigente: { message: 'La vigencia termina antes de empezar.', field: 'vigente_hasta' },
  ck_empleado_registro_pago_importes: { message: 'Los importes del pago no pueden ser negativos.' },
  empleado_id_persona_key: { message: 'Esa persona ya está registrada como empleado.', field: 'id_persona' },

  // Contabilidad
  ux_cuenta_asignacion_entidad_cuenta: {
    message: 'Esa cuenta ya está asignada a esta persona para el mismo uso.',
    field: 'id_cuenta',
  },
  ck_sub_tipo_por_tipo: {
    message:
      'El subtipo no corresponde al tipo: BALANCE admite ACTIVO, PASIVO o PATRIMONIO; RESULTADOS admite INGRESO o GASTO.',
    fields: ['sub_tipo', 'tipo'],
  },
  ck_sub_grupo_por_clase: {
    message:
      'El subgrupo no corresponde: activo y pasivo usan CORRIENTE o NO_CORRIENTE; ingreso y gasto usan ORDINARIO o EXTRAORDINARIO; patrimonio no lleva.',
    field: 'sub_grupo',
  },
  ux_periodo_contable_anio_mes: { message: 'Ese periodo contable ya existe.', field: 'mes' },
  ux_periodo_contable_codigo: { message: 'Ese periodo contable ya existe.', field: 'mes' },
  ux_transaccion_reversion_unica: { message: 'Ese asiento ya fue revertido.', code: 'DOCUMENTO_CONTABILIZADO' },
  ck_transaccion_venta_referencia: { message: 'La venta debe indicar qué se vendió o en qué tienda.' },
  ux_movimiento_detalle_devolucion: { message: 'Esa salida de inventario ya fue devuelta.' },
};

/** Nombre legible de los campos cuyo nombre técnico no se entiende solo. */
const ETIQUETAS_CAMPO: Record<string, string> = {
  id_aula: 'aula',
  id_materia_tree: 'materia',
  id_clase_por_hora: 'clase',
  id_grupo_cuenta: 'grupo de cuenta',
  id_bien: 'producto o activo',
  descripcion: 'descripción',
  codigo: 'código',
  telefono: 'teléfono',
  metodo_depreciacion: 'método de depreciación',
  metodo_valuacion: 'método de valuación',
  capitalizacion: 'capitalización',
  tipo_calculo_cuotas: 'cálculo de cuotas',
  vida_util_meses: 'vida útil en meses',
  haber_basico_pagado: 'haber básico',
  entidad_tipo: 'uso de la cuenta',
  id_persona_estudiante: 'alumno',
  id_persona_tutor: 'tutor',
  hora_ingreso: 'hora de ingreso',
  hora_salida: 'hora de salida',
  hora_llegada: 'hora de llegada',
  motivo_clase: 'motivo de la clase',
};

/** `['persona', 'cuenta', 'tipo']` → `persona, cuenta y tipo`. */
export function enumerar(nombres: string[]): string {
  return nombres.length < 2 ? (nombres[0] ?? '') : `${nombres.slice(0, -1).join(', ')} y ${nombres[nombres.length - 1]}`;
}

export function etiquetaCampo(campo: string): string {
  return ETIQUETAS_CAMPO[campo] ?? campo.replace(/^id_/, '').replace(/_/g, ' ');
}
