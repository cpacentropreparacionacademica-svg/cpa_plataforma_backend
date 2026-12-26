import type { Repeticion } from './tipos';

/**
 * Cuentas de calendario sobre texto (`YYYY-MM-DD`) y minutos. No usan la zona del equipo: una
 * fecha del centro es la misma se calcule donde se calcule.
 */
const DIA_MS = 24 * 60 * 60 * 1000;
const aNumero = (fecha: string) => Date.parse(`${fecha}T00:00:00Z`) / DIA_MS;

export const sumarDias = (fecha: string, dias: number): string =>
  new Date((aNumero(fecha) + dias) * DIA_MS).toISOString().slice(0, 10);

export const diasEntre = (desde: string, hasta: string): number => aNumero(hasta) - aNumero(desde);

/** 1 = lunes … 7 = domingo. */
export const diaDeSemana = (fecha: string): number => new Date(aNumero(fecha) * DIA_MS).getUTCDay() || 7;

/** `HH:mm` (o `HH:mm:ss`) → minutos desde la medianoche. */
export const aMinutos = (hora: string): number => Number(hora.slice(0, 2)) * 60 + Number(hora.slice(3, 5));

export const aHora = (minutos: number): string =>
  `${String(Math.floor(minutos / 60)).padStart(2, '0')}:${String(minutos % 60).padStart(2, '0')}`;

export const aMomento = (fecha: string, minutos: number): string => `${fecha}T${aHora(minutos)}:00`;

/** Minutos entre dos horas de pared `YYYY-MM-DDTHH:mm:ss`. Negativo si `hasta` es anterior. */
export const minutosEntre = (desde: string, hasta: string): number =>
  (Date.parse(`${hasta}Z`) - Date.parse(`${desde}Z`)) / 60000;

export const sumarMinutos = (momento: string, minutos: number): string =>
  new Date(Date.parse(`${momento}Z`) + minutos * 60000).toISOString().slice(0, 19);

/** Fechas de una serie. La primera siempre cuenta, aunque su día no esté entre los elegidos. */
export function fechasDeSerie(primera: string, repeticion?: Repeticion | null): string[] {
  if (!repeticion) return [primera];
  const excepto = new Set(repeticion.excepto ?? []);
  const fechas = [primera];
  for (let i = 1; i <= diasEntre(primera, repeticion.hasta); i += 1) {
    const fecha = sumarDias(primera, i);
    if (repeticion.dias.includes(diaDeSemana(fecha)) && !excepto.has(fecha)) fechas.push(fecha);
  }
  return fechas;
}

/** Los días de la serie cuando toda ella se corre. */
export const correrDias = (dias: number[], corrimiento: number): number[] =>
  dias.map((dia) => ((((dia - 1 + corrimiento) % 7) + 7) % 7) + 1).sort((a, b) => a - b);
