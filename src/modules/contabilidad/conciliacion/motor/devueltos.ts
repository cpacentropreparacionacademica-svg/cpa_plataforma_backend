import { bolivianos } from './pares';
import { Tablero } from './tablero';
import { ItemLibro } from './tipos';

/**
 * Un cobro que se devolvió con otro asiento, sin anularlo: si ninguno de los dos está en el banco, se
 * compensan. Es una suposición, así que solo se propone. Lo anulado de verdad se compensa antes.
 */
export function proponerDevueltos(libro: ItemLibro[], tablero: Tablero): void {
  const libres = libro.filter((i) => i.clase === 'ASIENTO' && i.personas.length && tablero.libre('l', i));
  const cobros = new Map<number, ItemLibro[]>();
  for (const item of libres) {
    if (item.importe > 0) cobros.set(item.importe, [...(cobros.get(item.importe) ?? []), item]);
  }
  for (const salida of libres.filter(({ importe }) => importe < 0)) {
    const suyos = (cobros.get(-salida.importe) ?? []).filter(
      (cobro) =>
        cobro.fecha <= salida.fecha &&
        tablero.libre('l', cobro) &&
        cobro.personas.some((persona) => salida.personas.includes(persona)),
    );
    if (!suyos.length) continue;
    const [ultimo, ...otros] = suyos.sort((a, b) => b.fecha.localeCompare(a.fecha) || a.id.localeCompare(b.id));
    const razones = [`Un cobro de ${bolivianos(ultimo.importe)} y su devolución a la misma persona: juntos suman cero`];
    tablero.proponer({
      nivel: 'PROBABLE',
      puntaje: otros.length ? 50 : 60,
      tipo: 'ANULADO_EN_LIBRO',
      banco: [],
      libro: [ultimo.id, salida.id],
      razones,
      empate: otros.length > 0,
      alternativas: otros.slice(0, 5).map((otro) => ({ banco: [], libro: [otro.id, salida.id], razones })),
    });
  }
}
