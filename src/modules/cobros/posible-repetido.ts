import { HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import type { Db } from './cobros.comun';

/** Dos pestañas o dos personas se cruzan en segundos. Pasado esto, repetir es una decisión. */
const MINUTOS = 5;

/** Uno igual y vigente. Las columnas van en el orden en que las envía cada servicio. */
const IGUALES = {
  PAQUETE: {
    tabla: 'contabilidad.paquete_alumno',
    vigente: `d.estado <> 'ANULADO'`,
    columnas: ['id_estudiante', 'id_paquete', 'minutos', 'precio', 'fecha_venta'],
    mensaje: 'Hace un momento ya se le vendió a este alumno un paquete igual.',
  },
  RECIBO: {
    tabla: 'contabilidad.recibo_cobro',
    vigente: '',
    columnas: ['id_estudiante', 'id_tutor', 'fecha', 'efectivo', 'qr', 'saldo_a_favor', 'referencia_qr'],
    mensaje: 'Hace un momento ya se registró un cobro igual.',
  },
  COBRO: {
    tabla: 'contabilidad.cobro_caja',
    vigente: `d.estado <> 'ANULADO'`,
    columnas: ['id_estudiante', 'fecha', 'total', 'efectivo', 'qr', 'saldo_a_favor', 'referencia_qr'],
    mensaje: 'Hace un momento ya se registró un cobro igual a este alumno.',
  },
  REBAJA: {
    tabla: 'contabilidad.rebaja_deuda',
    vigente: `d.estado NOT IN ('ANULADA', 'RECHAZADA')`,
    columnas: ['id_partida', 'fecha', 'importe'],
    mensaje: 'Hace un momento ya se registró una rebaja igual.',
  },
  DEVOLUCION: {
    tabla: 'contabilidad.devolucion_saldo',
    vigente: '',
    columnas: ['id_estudiante', 'fecha', 'importe'],
    mensaje: 'Hace un momento ya se registró una devolución igual.',
  },
};
const SIN_ANULAR = `NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = d.id_transaccion)`;

/**
 * La clave de idempotencia reconoce el reintento de un envío, no dos envíos del mismo documento.
 * Se llama con el alumno o el tutor ya bloqueado: el segundo espera al primero y lo ve.
 */
export async function exigirSinRepetir(
  db: Db,
  documento: keyof typeof IGUALES,
  esOtra: boolean | undefined,
  valores: unknown[],
): Promise<void> {
  if (esOtra) return;
  const { tabla, vigente, columnas, mensaje } = IGUALES[documento];
  const iguales = (await db.query(
    `SELECT 1 FROM ${tabla} d WHERE ${columnas.map((columna, i) => `d.${columna} IS NOT DISTINCT FROM $${i + 1}`).join(' AND ')}
        AND ${vigente || SIN_ANULAR} AND d.fecha_registro > clock_timestamp() - interval '${MINUTOS} minutes' LIMIT 1`,
    valores,
  )) as unknown[];
  if (!iguales.length) return;
  throw new ErrorNegocio(
    HttpStatus.CONFLICT,
    `${mensaje} Revisa si es el mismo. Si de verdad es otro, confírmalo o regístralo en ${MINUTOS} minutos.`,
    { code: 'YA_EXISTE', field: 'es_otra' },
  );
}
