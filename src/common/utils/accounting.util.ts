import { BadRequestException } from '@nestjs/common';
import { EntityManager } from 'typeorm';

export interface AsientoMovimiento {
  id_cuenta: number;
  debe: number;
  haber: number;
}

const ESTADOS_ACTIVOS = "('Activo', 'ACTIVO', 'activo')";

/**
 * Redondeo decimal «mitad hacia arriba». `Math.round(1.005 * 100) / 100` da 1 porque
 * 1.005 no es exacto en binario; desplazar el exponente sobre el texto lo evita.
 */
export function redondear(valor: number, decimales = 2): number {
  const absoluto = Math.abs(valor);
  const desplazado = Number(`${absoluto}e${decimales}`);
  if (!Number.isFinite(desplazado)) return Number(valor.toFixed(decimales));
  return Math.sign(valor) * Number(`${Math.round(desplazado)}e-${decimales}`) || 0;
}

/** Redondea a dos decimales y rechaza importes no numéricos. */
export function toMoneyNumber(value: unknown): number {
  const numberValue = Number(value ?? 0);
  // `Number(true)` es 1 y `Number([10])` es 10: un importe solo puede ser número o texto.
  const esImporte = value === undefined || value === null || ['number', 'string'].includes(typeof value);
  if (!esImporte || !Number.isFinite(numberValue)) {
    throw new BadRequestException('Los importes deben ser numéricos.');
  }
  return redondear(numberValue);
}

export function sumMovimientos(
  movimientos: Array<{ debe?: unknown; haber?: unknown }>,
): { debe: number; haber: number } {
  const debe = movimientos.reduce((total, movement) => total + toMoneyNumber(movement.debe), 0);
  const haber = movimientos.reduce((total, movement) => total + toMoneyNumber(movement.haber), 0);
  return { debe: redondear(debe), haber: redondear(haber) };
}

/**
 * La base de datos también valida el balance con un constraint trigger diferido,
 * pero comprobarlo antes de escribir permite devolver un 400 explicativo en vez
 * de que el rollback llegue al COMMIT con un mensaje de PostgreSQL.
 */
export function assertBalanced(movimientos: AsientoMovimiento[]): void {
  const totals = sumMovimientos(movimientos);
  if (Math.abs(totals.debe - totals.haber) > 0.009) {
    throw new BadRequestException(`El asiento no está balanceado. Debe=${totals.debe}, Haber=${totals.haber}.`);
  }
}

export function toOptionalPositiveInt(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function toOptionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  return text || undefined;
}

export async function insertMovimiento(
  manager: EntityManager,
  idTransaccion: number,
  movimiento: AsientoMovimiento,
  authUserId?: string,
): Promise<Record<string, unknown>> {
  const rows = (await manager.query(
    `INSERT INTO contabilidad.transaccion_movimiento_cuenta
      (id_transaccion, id_cuenta, debe, haber, id_usuario_creador)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [idTransaccion, movimiento.id_cuenta, movimiento.debe, movimiento.haber, authUserId || null],
  )) as Record<string, unknown>[];

  return rows[0];
}

/** Cuenta activa asignada a una configuración operativa, si existe. */
export async function buscarCuentaOperativa(manager: EntityManager, configuracion: string): Promise<number | undefined> {
  const rows = (await manager.query(
    `SELECT cco.id_cuenta
       FROM contabilidad.configuracion_cuenta_operativa cco
       JOIN contabilidad.cuenta c ON c.id_cuenta = cco.id_cuenta
      WHERE cco.codigo = $1
        AND COALESCE(cco.estado_registro, 'Activo') IN ${ESTADOS_ACTIVOS}
        AND COALESCE(c.estado_registro, 'Activo') IN ${ESTADOS_ACTIVOS}
      LIMIT 1`,
    [configuracion],
  )) as Array<{ id_cuenta: unknown }>;
  return toOptionalPositiveInt(rows[0]?.id_cuenta);
}

/**
 * Resuelve una cuenta operativa: primero la configurada por el contador y, si falta, el
 * código por defecto del plan de cuentas. El cliente HTTP no puede elegirla.
 */
export async function resolveCuentaOperativaId(
  manager: EntityManager,
  codigoConfiguracion: string,
  defaultCode: string,
  label: string,
): Promise<number> {
  return (
    (await buscarCuentaOperativa(manager, codigoConfiguracion)) ??
    resolveCuentaIdByCode(manager, defaultCode, `${label} (configuración ${codigoConfiguracion} ausente)`)
  );
}

export async function resolveCuentaIdByCode(
  manager: EntityManager,
  codigo: string,
  label: string,
): Promise<number> {
  const rows = (await manager.query(
    `SELECT id_cuenta FROM contabilidad.cuenta
      WHERE codigo = $1 AND COALESCE(estado_registro, 'Activo') IN ${ESTADOS_ACTIVOS}
      LIMIT 1`,
    [codigo],
  )) as Array<{ id_cuenta: unknown }>;

  const id = toOptionalPositiveInt(rows[0]?.id_cuenta);
  if (!id) {
    throw new BadRequestException(
      `No se encontró ${label}. Código buscado: ${codigo}. El contador debe configurarla en Cuentas operativas.`,
    );
  }
  return id;
}
