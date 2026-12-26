import type { Choque, Ocupado, Plan, TipoRecurso } from './tipos';
import { aHora } from './fechas';

const llave = (tipo: TipoRecurso, id: string, fecha: string) => `${tipo}/${id}/${fecha}`;
type Agenda = Map<string, Ocupado[]>;

function indexar(ocupados: Ocupado[]): Agenda {
  const agenda: Agenda = new Map();
  ocupados.forEach((ocupado) => anotar(agenda, ocupado));
  return agenda;
}

function anotar(agenda: Agenda, ocupado: Ocupado): void {
  const clave = llave(ocupado.tipo, ocupado.idRecurso, ocupado.fecha);
  const lista = agenda.get(clave);
  if (lista) lista.push(ocupado);
  else agenda.set(clave, [ocupado]);
}

const recursosDe = (plan: Plan): Array<[TipoRecurso, string]> => [
  ['TUTOR', plan.idTutor],
  ['AULA', plan.idAula],
  ...plan.alumnos.map((id): [TipoRecurso, string] => ['ALUMNO', id]),
];

/**
 * Todos los choques de un conjunto de clases, contra lo ya agendado y entre ellas mismas.
 * Los intervalos son [inicio, fin): tocarse no es chocar.
 */
export function buscarChoques(planes: Plan[], ocupados: Ocupado[]): Choque[] {
  const agenda = indexar(ocupados);
  const choques: Choque[] = [];
  for (const plan of planes) {
    for (const [tipo, id] of recursosDe(plan)) {
      for (const otro of agenda.get(llave(tipo, id, plan.fecha)) ?? []) {
        if (otro.inicio >= plan.fin || plan.inicio >= otro.fin) continue;
        choques.push({
          fecha: plan.fecha,
          tipo: otro.bloqueo ? 'BLOQUEO' : tipo,
          recurso: { tipo, id },
          inicio: otro.inicio,
          fin: otro.fin,
        });
      }
    }
    for (const [tipo, idRecurso] of recursosDe(plan)) {
      anotar(agenda, { tipo, idRecurso, fecha: plan.fecha, inicio: plan.inicio, fin: plan.fin, bloqueo: false });
    }
  }
  return choques.sort((a, b) => a.fecha.localeCompare(b.fecha) || a.inicio - b.inicio);
}

export interface Alternativas {
  id_aula: string | null;
  hora_inicio: string | null;
}

/** La primera aula, y la primera hora posterior del mismo día, que resuelven TODOS los choques. */
export function buscarAlternativas(
  planes: Plan[],
  ocupados: Ocupado[],
  opciones: { aulas: string[]; cierre: number; sePuede: (plan: Plan) => boolean },
): Alternativas {
  const [primero] = planes;
  const libre = (cambio: (plan: Plan) => Plan) => {
    const movidos = planes.map(cambio);
    return movidos.every(opciones.sePuede) && buscarChoques(movidos, ocupados).length === 0;
  };
  const idAula = opciones.aulas.find((id) => id !== primero.idAula && libre((plan) => ({ ...plan, idAula: id })));

  // Si las clases tienen horas distintas no existe «una hora» que proponer.
  const mismaHora = planes.every(({ inicio, fin }) => inicio === primero.inicio && fin === primero.fin);
  const duracion = primero.fin - primero.inicio;
  let hora: string | null = null;
  for (let inicio = primero.inicio + 15; mismaHora && !hora && inicio + duracion <= opciones.cierre; inicio += 15) {
    if (libre((plan) => ({ ...plan, inicio, fin: inicio + duracion }))) hora = aHora(inicio);
  }
  return { id_aula: idAula ?? null, hora_inicio: hora };
}
