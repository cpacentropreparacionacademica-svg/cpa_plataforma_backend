export interface Sumando {
  id: string;
  importe: number;
}

/** Trabajo máximo de una búsqueda: pasado esto se deja de buscar, no se cuelga. */
export class Presupuesto {
  constructor(private restante: number) {}
  gastar = (): boolean => (this.restante -= 1) >= 0;
  get agotado(): boolean {
    return this.restante <= 0;
  }
}

const MAX_SUMANDOS = 6;
const MAX_CANDIDATOS = 18;
const MAX_POR_BUSQUEDA = 20_000;

/**
 * Conjuntos de 2 a 6 importes que suman exactamente el objetivo. Se detiene al encontrar `maximo`:
 * con dos ya se sabe que es ambiguo. `completa: false` si no llegó a probarlo todo.
 */
export function sumasExactas(candidatos: Sumando[], objetivo: number, total: Presupuesto, maximo = 4) {
  const soluciones: string[][] = [];
  const propio = new Presupuesto(MAX_POR_BUSQUEDA);
  const lista = candidatos
    .filter(({ importe }) => importe > 0 && importe < objetivo)
    .sort((a, b) => b.importe - a.importe || a.id.localeCompare(b.id));
  const usables = lista.slice(0, MAX_CANDIDATOS);
  const queda = usables.map((_, i) => usables.slice(i).reduce((suma, { importe }) => suma + importe, 0));
  let completa = usables.length === lista.length;

  const buscar = (desde: number, falta: number, elegidos: string[]): void => {
    for (let i = desde; i < usables.length && soluciones.length < maximo; i += 1) {
      if (queda[i] < falta) return;
      if (!propio.gastar() || !total.gastar()) {
        completa = false;
        return;
      }
      const { id, importe } = usables[i];
      if (importe > falta) continue;
      if (importe === falta) {
        if (elegidos.length) soluciones.push([...elegidos, id]);
      } else if (elegidos.length + 1 < MAX_SUMANDOS) buscar(i + 1, falta - importe, [...elegidos, id]);
    }
  };
  if (usables.length > 1) buscar(0, objetivo, []);
  return { soluciones, completa };
}
