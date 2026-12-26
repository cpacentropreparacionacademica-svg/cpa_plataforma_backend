import type { EntityManager } from 'typeorm';
import { regla } from '../../agenda/agenda.errores';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { AlumnoDeCita, llaveDeSaldo } from '../../agenda/union-cobro';
import type { Db } from '../cobros.comun';

/**
 * Saldo a favor de un alumno: dinero que pagó de más y todavía no usó. Son sus partidas negativas.
 * Nunca se usa solo: quien cobra lo elige. Al declararlo en una clase queda apartado; se gasta al
 * confirmar, y anular el asiento lo devuelve.
 */
export async function saldosAFavor(db: Db, alumnos: AlumnoDeCita[]): Promise<Map<string, string>> {
  if (!alumnos.length) return new Map();
  const filas = (await db.query(
    `SELECT x.cita, x.alumno, contabilidad.fn_saldo_a_favor(x.alumno::bigint, x.fecha, x.cita::bigint)::text AS saldo
       FROM unnest($1::text[], $2::text[], $3::date[]) AS x(cita, alumno, fecha)`,
    [alumnos.map((a) => a.idCita), alumnos.map((a) => a.idEstudiante), alumnos.map((a) => a.fecha)],
  )) as Array<{ cita: string; alumno: string; saldo: string }>;
  return new Map(filas.map(({ cita, alumno, saldo }) => [llaveDeSaldo(cita, alumno), saldo]));
}

/** Requiere al alumno bloqueado: así dos cobros a la vez no cuentan con el mismo dinero. */
export async function exigirSaldoAFavor(
  db: Db,
  { idEstudiante, fecha, idCita = null }: { idEstudiante: string; fecha: string; idCita?: string | null },
  centavos: number,
  index?: number,
): Promise<void> {
  if (!centavos) return;
  const [{ saldo }] = (await db.query(
    `SELECT contabilidad.fn_saldo_a_favor($1::bigint, $2::date, $3::bigint)::text AS saldo`,
    [idEstudiante, fecha, idCita],
  )) as Array<{ saldo: string }>;
  if (centavos > aCentavos(saldo)) throw insuficiente(aCentavos(saldo), centavos, index);
}

/**
 * De qué partidas sale. Primero la más reciente que ya existía ese día: las anteriores sirven
 * también para las clases más viejas que todavía esperan.
 */
export async function elegirSaldoAFavor(
  db: Db,
  idEstudiante: string,
  fecha: string,
  centavos: number,
): Promise<Record<string, string>> {
  const elegidas: Record<string, string> = {};
  if (!centavos) return elegidas;
  const partidas = (await db.query(
    `SELECT id_partida::text AS id, (-saldo)::text AS saldo FROM contabilidad.partida_abierta
      WHERE entidad_tipo = 'ESTUDIANTE_CXC' AND id_estudiante = $1 AND saldo < 0 AND fecha <= $2::date
      ORDER BY fecha DESC, id_partida DESC`,
    [idEstudiante, fecha],
  )) as Array<{ id: string; saldo: string }>;
  let falta = centavos;
  for (const { id, saldo } of partidas) {
    const parte = Math.min(aCentavos(saldo), falta);
    if (parte) elegidas[id] = aImporte(parte);
    falta -= parte;
  }
  if (falta) throw insuficiente(centavos - falta, centavos);
  return elegidas;
}

/** El asiento que se cree dentro cancela esas partidas y gasta ese saldo a favor, y no otros. */
export async function conPartidas<T>(
  manager: EntityManager,
  { cobradas = {}, aFavor = {} }: { cobradas?: Record<string, string>; aFavor?: Record<string, string> },
  trabajo: () => Promise<T>,
): Promise<T> {
  const fijar = (unas: string, otras: string) =>
    manager.query(`SELECT set_config('cpa.partidas', $1, true), set_config('cpa.partidas_a_favor', $2, true)`, [
      unas,
      otras,
    ]);
  await fijar(JSON.stringify(cobradas), JSON.stringify(aFavor));
  const hecho = await trabajo();
  await fijar('', '');
  return hecho;
}

const insuficiente = (hay: number, pedido: number, index?: number) =>
  regla(
    'SALDO_A_FAVOR_INSUFICIENTE',
    'saldo_a_favor',
    `Al alumno le quedan Bs ${aImporte(hay)} a favor para esta fecha y pusiste Bs ${aImporte(pedido)}.`,
    index,
  );
