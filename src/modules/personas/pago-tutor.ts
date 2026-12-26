import { HttpStatus } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';

type Consultable = Pick<EntityManager, 'query'>;

/** Quien fija lo que se cobra por hora es quien fija lo que se paga. */
export const FIJAR_PAGO = 'SERVICIOS_EDUCATIVOS.TARIFA_CLASE.UPDATE';

const pagoDeHoy = (columna: string) => `(SELECT ${columna}
  FROM servicios_educativos.fn_pago_hora_tutor(c.id_tutor, servicios_educativos.fn_agenda_ahora()::date))`;

/** Lo que se paga hoy a cada tutor y de dónde sale. `c` es la ficha. */
export const PAGO_APLICADO = {
  pago_hora_aplicado: pagoDeHoy('pago_hora::text'),
  pago_hora_origen: pagoDeHoy('origen'),
};

const sinPagoPropio = (valor: unknown) => valor === undefined || valor === null || String(valor).trim() === '';

/** Al dar de alta: vacío usa el pago general (`null`); cero es cero a propósito. */
export function leerPagoPropio(valor: unknown): number | null {
  if (sinPagoPropio(valor)) return null;
  const pago = Number(valor);
  if (Number.isFinite(pago) && pago >= 0) return Math.round(pago * 100) / 100;
  throw new ErrorNegocio(HttpStatus.BAD_REQUEST, 'El pago por hora debe ser un número mayor o igual a cero.', {
    code: 'DATO_INVALIDO',
    field: 'pago_por_hora',
  });
}

export async function pagoAplicado(db: Consultable, idTutor: unknown): Promise<Record<string, unknown>> {
  const columnas = Object.entries(PAGO_APLICADO).map(([nombre, sql]) => `${sql} AS ${nombre}`);
  const [pago] = (await db.query(`SELECT ${columnas.join(', ')} FROM persona.persona_tutor c WHERE c.id_tutor = $1`, [
    idTutor,
  ])) as Array<Record<string, unknown>>;
  return pago;
}

/** Cambiar el pago propio pide `FIJAR_PAGO`. El formulario reenvía el mismo valor: eso no es cambiarlo. */
export async function exigirPermisoDePago(
  db: Consultable,
  permisos: ReadonlySet<string>,
  idTutor: unknown,
  { pago_por_hora: nuevo }: Record<string, unknown>,
): Promise<void> {
  if (nuevo === undefined || permisos.has(FIJAR_PAGO)) return;
  const [ficha] = (await db.query(`SELECT pago_por_hora AS actual FROM persona.persona_tutor WHERE id_tutor = $1`, [
    idTutor,
  ])) as Array<{ actual: string | null }>;
  if (!ficha) return;
  const igual = sinPagoPropio(nuevo)
    ? ficha.actual === null
    : ficha.actual !== null && Number(nuevo) === Number(ficha.actual);
  if (!igual) throw sinPermisoDePago();
}

export const sinPermisoDePago = () =>
  new ErrorNegocio(HttpStatus.FORBIDDEN, 'No tienes permiso para fijar cuánto se paga por hora.', {
    code: 'SIN_PERMISO',
    field: 'pago_por_hora',
  });
