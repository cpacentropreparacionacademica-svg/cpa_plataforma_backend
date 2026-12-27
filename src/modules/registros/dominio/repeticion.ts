import { HttpStatus } from '@nestjs/common';
import type { Db } from '../../agenda/servicios/sesion-agenda.service';
import { sumarDias } from '../../agenda/dominio/fechas';
import { Cuerpo } from './cuerpo';
import { clasesDe, Dia, DIAS, Regla, Sesion, Turno } from './sesiones';

export const MAXIMO_SESIONES = 300;
export const MAXIMO_DIAS = 366;
const { BAD_REQUEST, UNPROCESSABLE_ENTITY } = HttpStatus;

/** Cada cuántas semanas y cómo termina: en una fecha o tras un número de clases. */
export interface Repeticion {
  cadaSemanas: number;
  fin: string | null;
  tras: number | null;
  /** Dónde mostrar un error de la fecha final. */
  campoFin: string;
}

const incumple = (cuerpo: Cuerpo, campo: string, mensaje: string) =>
  cuerpo.error(campo, mensaje, 'REGLA_NO_CUMPLIDA', UNPROCESSABLE_ENTITY);

export function leerHorario(cuerpo: Cuerpo): Turno[] {
  const turnos = cuerpo.lista('horario', DIAS.length).map((fila) => {
    const turno = {
      dia: fila.opcionObligatoria<Dia>('dia', DIAS, 'Elige el día.'),
      desde: fila.hora('desde'),
      hasta: fila.hora('hasta'),
    };
    if (turno.hasta <= turno.desde) {
      throw incumple(fila, 'hasta', 'La hora de salida debe ser después de la de entrada.');
    }
    return turno;
  });
  if (!turnos.length) cuerpo.falta('horario', 'Elige al menos un día de clase.');
  if (new Set(turnos.map(({ dia }) => dia)).size < turnos.length) {
    throw incumple(cuerpo, 'horario', 'Cada día va una sola vez.');
  }
  return turnos;
}

/** Sin `repeticion`, `null`: se registra como antes, cada semana hasta `fecha_fin`. */
export function leerRepeticion(cuerpo: Cuerpo): Repeticion | null {
  const parte = cuerpo.parte('repeticion');
  if (!parte) return null;
  const cadaSemanas = parte.entero('cada_semanas', 1, 8) ?? 1;
  const termina = parte.parte('termina') ?? parte.falta('termina', 'Elige cuándo termina.');
  const [fin, tras] = [termina.fecha('fecha'), termina.entero('tras', 1, MAXIMO_SESIONES)];
  if (!fin && !tras) termina.falta('fecha', 'Elige cuándo termina.');
  if (fin && tras) {
    throw parte.error('termina', 'Elige una fecha o un número de clases, no las dos.', 'DATO_INVALIDO', BAD_REQUEST);
  }
  return { cadaSemanas, fin, tras, campoFin: 'repeticion.termina.fecha' };
}

/** La regla con su tope: un curso dura como máximo un año. */
export function reglaDe(cuerpo: Cuerpo, inicio: string, turnos: Turno[], repeticion: Repeticion, sin: string[]): Regla {
  const { cadaSemanas, fin, tras, campoFin } = repeticion;
  const tope = sumarDias(inicio, MAXIMO_DIAS);
  if (fin && fin < inicio) throw incumple(cuerpo, campoFin, 'Debe terminar después de empezar.');
  if (fin && fin > tope) throw incumple(cuerpo, campoFin, 'Un curso dura como máximo un año.');
  return { turnos, cadaSemanas, fin: fin ?? tope, tras, sin };
}

/** Todas las clases de un curso nuevo. */
export function programar(cuerpo: Cuerpo, regla: Regla, inicio: string, { campoFin }: Repeticion): Sesion[] {
  const sesiones = clasesDe(regla, inicio);
  if (regla.tras !== null && sesiones.length < regla.tras) throw pasaDelAnio(cuerpo);
  if (!sesiones.length) throw incumple(cuerpo, 'horario', 'Entre esas fechas no cae ninguno de los días elegidos.');
  if (sesiones.length > MAXIMO_SESIONES) throw demasiadas(cuerpo, campoFin);
  return sesiones;
}

export const pasaDelAnio = (cuerpo: Cuerpo) =>
  incumple(
    cuerpo,
    'repeticion.termina.tras',
    'Con esos días, el curso duraría más de un año. Baja el número de clases.',
  );
export const demasiadas = (cuerpo: Cuerpo, campo: string) =>
  incumple(cuerpo, campo, `Son más de ${MAXIMO_SESIONES} clases. Acorta las fechas.`);

const NOMBRE_ANTERIOR: Record<number, string> = { 1: 'CADA SEMANA', 2: 'CADA QUINCENA' };

/** Guarda los días y sus horas. Con `id`, sobre ese horario: los días que ya no van quedan vacíos. */
export async function guardarHorario(
  db: Db,
  actor: string | null,
  turnos: Turno[],
  cadaSemanas: number,
  id: string | null = null,
): Promise<string> {
  // Los nombres de columna salen de DIAS, no de lo que llegó.
  const campos = DIAS.flatMap((dia) => [`hora_inicio_${dia}`, `hora_fin_${dia}`]);
  const horas = DIAS.flatMap((dia) => {
    const turno = turnos.find((uno) => uno.dia === dia);
    return [turno?.desde ?? null, turno?.hasta ?? null];
  });
  const valores = [NOMBRE_ANTERIOR[cadaSemanas] ?? null, actor, ...horas];
  if (id) {
    await db.query(
      `UPDATE servicios_educativos.horarios SET repeticion = $1, id_usuario_modificacion = $2,
              version_registro = COALESCE(version_registro, 1) + 1, ${campos.map((campo, i) => `${campo} = $${i + 3}`).join(', ')}
        WHERE id_horario = $${valores.length + 1}`,
      [...valores, id],
    );
    return id;
  }
  const [fila] = (await db.query(
    `INSERT INTO servicios_educativos.horarios (repeticion, id_usuario, ${campos.join(', ')})
     VALUES (${valores.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id_horario`,
    valores,
  )) as Array<{ id_horario: string }>;
  return String(fila.id_horario);
}
