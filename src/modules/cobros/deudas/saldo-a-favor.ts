import type { EntityManager } from 'typeorm';
import { conflicto, regla } from '../../agenda/agenda.errores';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { AlumnoDeCita, llaveDeSaldo } from '../../agenda/union-cobro';
import type { Db } from '../cobros.comun';

/**
 * Saldo a favor de un alumno: dinero que pagó de más y todavía no usó. Está en su cuenta de pasivo; lo
 * que dejó un asiento manual, en su cuenta por cobrar. Para quien cobra es uno solo.
 * Nunca se usa solo: quien cobra lo elige. Al declararlo en una clase queda apartado; se gasta al
 * confirmar, y anular el asiento lo devuelve. Quien no está en la respuesta no tiene.
 */
export async function saldosAFavor(db: Db, alumnos: AlumnoDeCita[]): Promise<Map<string, string>> {
  if (!alumnos.length) return new Map();
  // Casi nadie tiene saldo: sin una partida a favor ni un anticipo da cero, y no hace falta calcularlo en cada clase.
  const filas = (await db.query(
    `WITH con_dinero AS MATERIALIZED (
       SELECT a.id FROM (SELECT DISTINCT unnest($2::bigint[]) AS id) a
        WHERE EXISTS (SELECT FROM contabilidad.fn_partidas_a_favor(a.id))
           OR EXISTS (SELECT FROM contabilidad.v_anticipo_de_clase v WHERE v.id_estudiante = a.id))
     SELECT x.cita, x.alumno, contabilidad.fn_saldo_a_favor(d.id, x.fecha, x.cita::bigint)::text AS saldo
       FROM unnest($1::text[], $2::text[], $3::date[]) AS x(cita, alumno, fecha) JOIN con_dinero d ON d.id = x.alumno::bigint`,
    [alumnos.map((a) => a.idCita), alumnos.map((a) => a.idEstudiante), alumnos.map((a) => a.fecha)],
  )) as Array<{ cita: string; alumno: string; saldo: string }>;
  return new Map(filas.map(({ cita, alumno, saldo }) => [llaveDeSaldo(cita, alumno), saldo]));
}

/** Lo que cada alumno pagó en caja para esa misma clase, con check o sin él. */
export async function anticiposDeClase(db: Db, alumnos: AlumnoDeCita[]): Promise<Map<string, string>> {
  if (!alumnos.length) return new Map();
  const filas = (await db.query(
    `SELECT id_cita::text AS cita, id_estudiante::text AS alumno, SUM(importe)::numeric(12,2)::text AS importe
       FROM contabilidad.v_anticipo_de_clase WHERE id_cita = ANY ($1::bigint[]) GROUP BY 1, 2`,
    [alumnos.map(({ idCita }) => idCita)],
  )) as Array<{ cita: string; alumno: string; importe: string }>;
  return new Map(filas.map(({ cita, alumno, importe }) => [llaveDeSaldo(cita, alumno), importe]));
}

/**
 * Lo que ya entregó por adelantado, espera el check y no se ve en ninguna de sus clases: un anticipo suelto, o
 * el de una clase que se canceló o de la que salió. Sin esto se le cobraría dos veces.
 */
export const COBRADO_POR_REVISAR = `
  SELECT c.id_cobro::text AS id, c.numero, c.fecha::text, x.importe::numeric(12,2)::text AS importe FROM contabilidad.cobro_caja c
    CROSS JOIN LATERAL (SELECT c.queda_a_favor + COALESCE(SUM(r.importe), 0) AS importe FROM contabilidad.cobro_caja_renglon r
       WHERE r.id_cobro = c.id_cobro AND r.version = c.version AND r.tipo IN ('CLASE', 'ANTICIPO')
         AND NOT EXISTS (SELECT 1 FROM contabilidad.v_anticipo_de_clase v WHERE v.id_renglon = r.id_renglon)) x
   WHERE c.id_estudiante = $1 AND c.estado IN ('POR_REVISAR', 'OBSERVADO') AND x.importe > 0 ORDER BY c.fecha, c.id_cobro`;

/** Lo que apartó esa clase o esa declaración no cuenta: es la que se está corrigiendo. */
interface SaldoPedido {
  idEstudiante: string;
  fecha: string;
  idCita?: string | null;
  idDeclaracion?: string | null;
}

/** Requiere al alumno bloqueado: así dos cobros a la vez no cuentan con el mismo dinero. */
export async function exigirSaldoAFavor(
  db: Db,
  { idEstudiante, fecha, idCita = null, idDeclaracion = null }: SaldoPedido,
  centavos: number,
  index?: number,
): Promise<void> {
  if (!centavos) return;
  const [{ saldo }] = (await db.query(
    idDeclaracion
      ? `SELECT contabilidad.fn_saldo_a_favor_sin($1::bigint, $2::date, $3::bigint)::text AS saldo`
      : `SELECT contabilidad.fn_saldo_a_favor($1::bigint, $2::date, $3::bigint)::text AS saldo`,
    [idEstudiante, fecha, idDeclaracion ?? idCita],
  )) as Array<{ saldo: string }>;
  if (centavos <= aCentavos(saldo)) return;
  throw insuficiente(aCentavos(saldo), centavos, index, await sinCheck(db, idEstudiante));
}

/** Lo que dejó en caja a su favor y todavía espera el check. Lo que pagó para una clase es de esa clase. */
async function sinCheck(db: Db, idEstudiante: string): Promise<number> {
  const [{ importe }] = (await db.query(
    `SELECT COALESCE(SUM(x.importe::numeric), 0)::numeric(12,2)::text AS importe FROM (${COBRADO_POR_REVISAR}) x
      WHERE x.numero <> contabilidad.fn_documento_en_curso()`,
    [idEstudiante],
  )) as Array<{ importe: string }>;
  return aCentavos(importe);
}

/** Quien tiene dinero a su favor todavía puede pagar: primero se usa ese dinero, y se castiga lo que falte. */
export async function exigirSinSaldoLibre(db: Db, idEstudiante: string, hoy: string): Promise<void> {
  const [{ saldo }] = (await db.query(`SELECT contabilidad.fn_saldo_a_favor($1::bigint, $2::date)::text AS saldo`, [
    idEstudiante,
    hoy,
  ])) as Array<{ saldo: string }>;
  const espera = await sinCheck(db, idEstudiante);
  if (!aCentavos(saldo) && !espera) return;
  const partes = [
    aCentavos(saldo) ? `tiene Bs ${saldo} a favor` : '',
    espera ? `dejó Bs ${aImporte(espera)} que esperan el check` : '',
  ].filter(Boolean);
  throw conflicto(
    'TIENE_SALDO_A_FAVOR',
    `El alumno ${partes.join(' y ')}. Úsalos primero para pagar y castiga solo lo que falte.`,
    { a_favor: aImporte(aCentavos(saldo)), por_revisar: aImporte(espera) },
  );
}

export interface SaldoElegido {
  /** Partidas de su cuenta de pasivo. */
  cobradas: Record<string, string>;
  /** Partidas negativas de su cuenta por cobrar, y cuánto suman en centavos. */
  aFavor: Record<string, string>;
  enDeuda: number;
}

/** De qué partidas sale. Lo decide la base, igual que para el asiento propuesto. */
export async function elegirSaldoAFavor(
  db: Db,
  idEstudiante: string,
  fecha: string,
  centavos: number,
  /** La clase que se cobra: su anticipo va primero. */
  idCita: string | null = null,
): Promise<SaldoElegido> {
  const elegido: SaldoElegido = { cobradas: {}, aFavor: {}, enDeuda: 0 };
  if (!centavos) return elegido;
  const partidas = (await db.query(
    `SELECT id_partida::text AS id, importe::text, en_deuda FROM contabilidad.fn_elegir_saldo_a_favor($1, $2::date, $3::numeric, $4::bigint)`,
    [idEstudiante, fecha, aImporte(centavos), idCita],
  )) as Array<{ id: string; importe: string; en_deuda: boolean }>;
  let falta = centavos;
  for (const { id, importe, en_deuda } of partidas) {
    elegido[en_deuda ? 'aFavor' : 'cobradas'][id] = importe;
    if (en_deuda) elegido.enDeuda += aCentavos(importe);
    falta -= aCentavos(importe);
  }
  if (falta) throw insuficiente(centavos - falta, centavos);
  return elegido;
}

export function juntarSaldos(elegidos: Iterable<SaldoElegido>): Pick<SaldoElegido, 'cobradas' | 'aFavor'> {
  const todos = { cobradas: {}, aFavor: {} };
  for (const { cobradas, aFavor } of elegidos) {
    Object.assign(todos.cobradas, cobradas);
    Object.assign(todos.aFavor, aFavor);
  }
  return todos;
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

const insuficiente = (hay: number, pedido: number, index?: number, espera = 0) =>
  regla(
    'SALDO_A_FAVOR_INSUFICIENTE',
    'saldo_a_favor',
    `Al alumno le quedan Bs ${aImporte(hay)} a favor para esta fecha y pusiste Bs ${aImporte(pedido)}.${espera ? ` Otros Bs ${aImporte(espera)} esperan el check de contabilidad y todavía no se pueden usar.` : ''}`,
    index,
    { a_favor: aImporte(hay), por_revisar: aImporte(espera) },
  );
