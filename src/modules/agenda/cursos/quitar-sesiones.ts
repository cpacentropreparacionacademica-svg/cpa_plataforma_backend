import { sumarDias } from '../dominio/fechas';
import type { Turno } from '../servicios/motor-agenda.service';
import { CursoRegla, guardarRegla } from './curso-regla';
import { sinClases, suDia, ultimaDe } from './reparto';
import { cancelarSesiones, SesionFila } from './sesiones.repository';

/**
 * Cancela esas clases y deja la repetición del curso de acuerdo con las que quedan. `sueltas`: se quitan esos
 * días y el curso sigue; si no, son las que faltan y el curso termina en la última que queda.
 */
export async function quitarSesiones(
  { manager, sesion, hoy }: Turno,
  curso: CursoRegla,
  todas: SesionFila[],
  quitadas: SesionFila[],
  motivo: string,
  sueltas: boolean,
): Promise<void> {
  const ids = quitadas.map(({ id }) => id);
  await cancelarSesiones(manager, sesion.idPersona, ids, motivo);
  const vivas = todas.filter(({ viva }) => viva);
  const quedan = vivas.filter(({ id }) => !ids.includes(id));
  const [antes, ultima] = [ultimaDe(vivas), ultimaDe(quedan)];
  // Las que ya no se daban siguen sin darse, aunque el curso termine antes y se alargue después.
  const { suyos, otros } = sinClases(curso, vivas, hoy);
  await guardarRegla(manager, sesion.idPersona, curso, {
    ...curso,
    sin: [...suyos, ...otros, ...(sueltas ? quitadas.map(suDia) : [])],
    tras: curso.tras === null ? null : quedan.length || null,
    // Termina en la última que queda; si no queda ninguna, ya no admite matrículas.
    fin: sueltas && ultima === antes ? curso.fin : (ultima ?? sumarDias(hoy, -1)),
  });
}
