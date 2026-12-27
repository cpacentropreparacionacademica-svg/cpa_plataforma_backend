import type { MensajeRestriccion } from './database-error-mensajes';

/** Restricciones de cobros, paquetes y pagos a tutores. */
export const MENSAJES_COBROS: Record<string, MensajeRestriccion> = {
  ck_auxiliar_derivado: { code: 'DOCUMENTO_CONTABILIZADO', status: 409 },
  ck_titular_estable: { code: 'DOCUMENTO_CONTABILIZADO', status: 409 },
  ck_auxiliar_paquete: { code: 'AUXILIAR_NO_CUADRA', status: 409 },
  ck_clase_sin_declaracion: { code: 'TRANSICION_NO_PERMITIDA', status: 409 },
  ck_declaracion_motivo_diferencia: { code: 'DATO_OBLIGATORIO', status: 422, field: 'motivo_diferencia' },
  ck_declaracion_efectivo_matricula: { code: 'IMPORTE_NO_COINCIDE', status: 422, field: 'efectivo_recibido' },
  ck_declaracion_qr: { code: 'QR_NO_COINCIDE', status: 422, field: 'qr_recibido' },
  ck_declaracion_rebaja: { code: 'REBAJA_POR_AUTORIZAR', status: 409 },
  ck_declaracion_transicion: { code: 'TRANSICION_NO_PERMITIDA', status: 409 },
  ck_historial_inmutable: { code: 'DOCUMENTO_CONTABILIZADO', status: 409 },
  ck_matricula_con_cobro: { code: 'MATRICULA_CON_COBRO', status: 409 },
  ck_sesion_liquidada: { code: 'DOCUMENTO_CONTABILIZADO', status: 409 },
  ck_clase_curso_cancelada: { code: 'TRANSICION_NO_PERMITIDA', status: 409 },
  ck_liquidacion_cerrada: { code: 'TRANSICION_NO_PERMITIDA', status: 409 },
  ck_liquidacion_cuadra: { code: 'AUXILIAR_NO_CUADRA', status: 409 },
  ck_paquete_separacion: { code: 'SEPARACION_DE_FUNCIONES', status: 403 },
  ck_paquete_transicion: { code: 'TRANSICION_NO_PERMITIDA', status: 409 },
  ck_pago_qr_alcanza: {
    message: 'Ese pago por QR ya no alcanza. Actualiza la pantalla.',
    code: 'QR_EXCEDE_DISPONIBLE',
    status: 409,
    field: 'qr',
  },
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
};
