import { clasesDe, turnoDe } from '../../registros/dominio/sesiones';
import type { CursoRegla } from './curso-regla';
import type { SesionFila } from './sesiones.repository';

/** El día de la repetición al que responde una clase, aunque se haya movido sola. */
export const suDia = ({ fechaRegla, fecha }: SesionFila) => fechaRegla ?? fecha;
export const ultimaDe = (sesiones: Array<{ fecha: string }>) =>
  sesiones
    .map(({ fecha }) => fecha)
    .sort()
    .pop();

export interface Reparto {
  /** De quién es cada día de la repetición. */
  duenas: Map<string, SesionFila>;
  /** Clases que no responden a ningún día: agregadas a mano, movidas aparte o de antes de que rija. */
  sueltas: SesionFila[];
}

/**
 * Qué clase responde a cada día. Se deduce de las clases que hay y no de lo que alguien anotó al cambiarlas:
 * así vale igual lo que se hizo desde el calendario, desde la pantalla de clases o con la versión anterior.
 */
export function repartir(curso: CursoRegla, vivas: SesionFila[]): Reparto {
  const duenas = new Map<string, SesionFila>();
  const sueltas: SesionFila[] = [];
  const hasta = curso.fin ?? ultimaDe(vivas) ?? '';
  const orden = (una: SesionFila) => (una.fechaRegla ? 0 : sigueLaHora(curso, una) ? 1 : 2);
  for (const una of [...vivas].sort((a, b) => orden(a) - orden(b))) {
    const dia = suDia(una);
    const responde = dia >= (curso.base ?? '') && una.fecha <= hasta && turnoDe(curso, dia);
    if (responde && !duenas.has(dia)) duenas.set(dia, una);
    else sueltas.push(una);
  }
  return { duenas, sueltas };
}

/** ¿Va a la hora de la repetición? A la que alguien cambió de hora no se le toca. */
export function sigueLaHora(curso: CursoRegla, una: SesionFila): boolean {
  const turno = turnoDe(curso, suDia(una));
  return !una.fechaRegla && turno?.desde === una.desde && turno.hasta === una.hasta;
}

/**
 * Los días que le tocarían al curso y no tienen clase: los que se saltaron y los que quedaron vacíos porque
 * su clase se canceló, se movió o se dio de baja. `otros`: los guardados que hoy no caen en la repetición.
 */
export function sinClases(curso: CursoRegla, vivas: SesionFila[], hoy: string): { suyos: string[]; otros: string[] } {
  const { duenas } = repartir(curso, vivas);
  const base = curso.base ?? hoy;
  const fin = curso.fin ?? ultimaDe(vivas) ?? '';
  const vacios = fin ? clasesDe({ ...curso, fin, tras: null, sin: [] }, base > hoy ? base : hoy) : [];
  const conClase = new Set([...duenas.keys(), ...vivas.map(({ fecha }) => fecha)]);
  const libres = [...new Set([...curso.sin, ...vacios.map(({ fecha }) => fecha)])]
    .filter((fecha) => !conClase.has(fecha))
    .sort();
  const esSuyo = (fecha: string) => fecha >= base && Boolean(turnoDe(curso, fecha));
  return { suyos: libres.filter(esSuyo), otros: libres.filter((fecha) => !esSuyo(fecha)) };
}
