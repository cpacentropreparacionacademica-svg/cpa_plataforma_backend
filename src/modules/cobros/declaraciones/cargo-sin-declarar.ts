import type { EntityManager } from 'typeorm';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import type { AlumnoCierreDto } from '../../agenda/dto/dictado.dto';
import { HechoAgenda, llaveDeSaldo } from '../../agenda/union-cobro';
import { anticiposDeClase, saldosAFavor } from '../deudas/saldo-a-favor';

/**
 * Nadie vino o se canceló tarde: no se cobró nada en el momento. El cargo sale de lo que el alumno ya había pagado
 * en caja para esa misma clase, si sigue libre, y lo que falte queda como deuda. Lo que sobre queda a su favor.
 *
 * Nunca toma dinero de otro cobro: ese lo decide una persona. Tampoco el de un cobro sin check cuya clase se canceló,
 * porque todavía no es saldo: queda como deuda, y contabilidad la salda al revisar los dos. Con los alumnos bloqueados.
 */
export async function sinDeclarar(
  manager: EntityManager,
  { idCita, anticipos }: HechoAgenda,
  alumnos: Array<{ id: string; cargo: string | null }>,
  fecha: string,
): Promise<AlumnoCierreDto[]> {
  const pedidos = alumnos.map(({ id }) => ({ idCita, idEstudiante: id, fecha }));
  const suyos = anticipos ?? (await anticiposDeClase(manager, pedidos));
  const libres = await saldosAFavor(manager, pedidos);
  return alumnos.flatMap(({ id, cargo }) => {
    if (cargo === null) return [];
    const llave = llaveDeSaldo(idCita, id);
    const usa = Math.min(aCentavos(cargo), aCentavos(suyos.get(llave)), aCentavos(libres.get(llave)));
    return [{ id, falta: true, saldo_a_favor: aImporte(usa), debe: aImporte(aCentavos(cargo) - usa) }];
  });
}
