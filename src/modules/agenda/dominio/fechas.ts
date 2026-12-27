import { clasesDe, DIAS } from '../../registros/dominio/sesiones';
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

/** Cuándo termina: un día o un número de clases. */
export const terminaDe = ({ hasta, termina }: Repeticion): { fin: string | null; tras: number | null } => ({
  fin: (termina ? termina.fecha : hasta) ?? null,
  tras: termina?.tras ?? null,
});

/**
 * Fechas de una serie, con la misma cuenta que los cursos. La primera siempre cuenta, aunque su día no
 * esté entre los elegidos. `tope`: hasta dónde se busca cuando termina tras un número de clases.
 */
export function fechasDeSerie(primera: string, repeticion: Repeticion, tope: string): string[] {
  const { fin, tras } = terminaDe(repeticion);
  const regla = {
    turnos: repeticion.dias.map((dia) => ({ dia: DIAS[dia - 1], desde: '', hasta: '' })),
    cadaSemanas: repeticion.cada_semanas ?? 1,
    fin: fin ?? tope,
    tras: tras === null ? null : tras - 1,
    sin: [...(repeticion.excepto ?? []), primera],
  };
  return [primera, ...clasesDe(regla, primera).map(({ fecha }) => fecha)];
}

/** Los días de la serie cuando toda ella se corre. */
export const correrDias = (dias: number[], corrimiento: number): number[] =>
  dias.map((dia) => ((((dia - 1 + corrimiento) % 7) + 7) % 7) + 1).sort((a, b) => a - b);
