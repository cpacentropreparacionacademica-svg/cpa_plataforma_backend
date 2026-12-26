export const DIAS = ['lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'] as const;
export type Dia = (typeof DIAS)[number];

export interface Turno {
  dia: Dia;
  desde: string;
  hasta: string;
}

export interface Sesion {
  fecha: string;
  desde: string;
  hasta: string;
}

const UN_DIA = 86_400_000;

/** Las clases de un curso: cada día de la semana elegido, de la primera a la última fecha. */
export function sesionesDe(turnos: Turno[], inicio: string, fin: string, sin: string[] = []): Sesion[] {
  const libres = new Set(sin);
  const sesiones: Sesion[] = [];
  for (let dia = Date.parse(`${inicio}T00:00:00Z`); dia <= Date.parse(`${fin}T00:00:00Z`); dia += UN_DIA) {
    const fecha = new Date(dia).toISOString().slice(0, 10);
    // Domingo es 0 y no hay clases ese día.
    const nombre = DIAS[new Date(dia).getUTCDay() - 1];
    const turno = turnos.find((candidato) => candidato.dia === nombre);
    if (turno && !libres.has(fecha)) sesiones.push({ fecha, desde: turno.desde, hasta: turno.hasta });
  }
  return sesiones;
}
