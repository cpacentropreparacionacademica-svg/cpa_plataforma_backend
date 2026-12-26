import type { MensajeRestriccion } from './database-error-mensajes';

/** Restricciones de compras, deudas y registros sin asiento. */
export const MENSAJES_DE_COMPRAS: Record<string, MensajeRestriccion> = {
  ck_pago_mayor_al_saldo: { code: 'MAYOR_AL_SALDO', status: 409, field: 'importe' },
  ck_cuota_mayor_al_saldo: { code: 'MAYOR_AL_SALDO', status: 409, field: 'capital_amortizado' },
  ck_cuota_con_asiento: { code: 'REGLA_NO_CUMPLIDA', status: 409, field: 'id_deuda' },
  ck_deuda_anulada: { code: 'DEUDA_ANULADA', status: 409, field: 'id_deuda' },
  uq_regularizacion_vigente: { message: 'El contador ya revisó ese registro.', code: 'YA_REVISADO', status: 409 },
};
