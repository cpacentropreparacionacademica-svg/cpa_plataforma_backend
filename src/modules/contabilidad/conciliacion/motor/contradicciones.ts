import { Calendario } from './fechas';
import { Nombres } from './nombres';
import { Grupo, Referencias } from './referencias';
import { LineaBanco } from './tipos';

/**
 * Grupos con la misma referencia que otra prueba desmiente. Una cifra mal copiada en CPA puede dar
 * justo la referencia de otro pago del mismo monto; se nota porque:
 *   - el banco nombra a otra persona, la conozca CPA o no;
 *   - hay otro abono igual a nombre de quien aparece en CPA; o
 *   - queda suelto un movimiento igual cuya referencia casi coincide.
 */
export function contradichos(
  banco: LineaBanco[],
  grupos: Grupo[],
  nombres: Nombres,
  referencias: Referencias,
  calendario: Calendario,
  ventana: number,
): Set<Grupo> {
  const dudosos = new Set<Grupo>();
  const deLinea = new Map<string, Grupo>();
  const deItem = new Map<string, Grupo>();
  const lineasDe = new Map<string, LineaBanco[]>();
  for (const grupo of grupos) {
    for (const { id } of grupo.banco) deLinea.set(id, grupo);
    for (const { id } of grupo.libro) deItem.set(id, grupo);
  }
  for (const linea of banco) {
    for (const persona of nombres.nombradas(linea.id)) lineasDe.set(persona, [...(lineasDe.get(persona) ?? []), linea]);
    const suyo = deLinea.get(linea.id);
    for (const item of referencias.cercanos(linea)) {
      const otro = deItem.get(item.id);
      if (item.importe !== linea.importe || suyo === otro || (suyo && otro)) continue;
      if (referencias.comparar(linea, item).tipo) dudosos.add((suyo ?? otro) as Grupo);
    }
  }
  const personasDe = (grupo: Grupo) => new Set(grupo.libro.flatMap(({ personas }) => personas));
  for (const grupo of grupos) {
    const personas = personasDe(grupo);
    const nombradas = grupo.banco.flatMap(({ id }) => [...nombres.nombradas(id)]);
    const confirmadas = grupo.banco.flatMap(({ id }) => [...nombres.confirmadas(id)]);
    if (confirmadas.some((persona) => personas.has(persona))) continue;
    if (nombradas.some((persona) => !personas.has(persona))) dudosos.add(grupo);
    if (grupo.banco.some(({ id }) => nombres.nombraAOtro(id, [...personas]))) dudosos.add(grupo);
    for (const item of grupo.libro) {
      const rival = item.personas
        .flatMap((persona) => lineasDe.get(persona) ?? [])
        .some((linea) => {
          const suyo = deLinea.get(linea.id);
          const explicada = suyo && item.personas.some((persona) => personasDe(suyo).has(persona));
          return linea.importe === item.importe && !explicada && calendario.dias(linea.fecha, item.fecha) <= ventana;
        });
      if (rival) dudosos.add(grupo);
    }
  }
  return dudosos;
}
