import { BadRequestException } from '@nestjs/common';

/** Entero no negativo de la URL. `?limit=abc` llegaba a la base como NaN y salía un 500. */
export function readListNumber(value: unknown, field: string, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new BadRequestException(`El parámetro ${field} debe ser un número entero mayor o igual a cero.`);
  }
  return parsed;
}
