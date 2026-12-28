import type { EntityManager } from 'typeorm';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import type { GanchoAnulacion } from '../../contabilidad/asiento/anulacion.service';
import { bloquearAlumnos, conflicto } from '../cobros.comun';
import { documentoDelAsiento } from '../documento-del-asiento';

interface Hueco {
  fecha: string;
  /** Centavos que faltan para lo prometido hasta esa fecha. */
  falta: number;
}

interface Promesa {
  /** Nulo: es un cobro de caja sin check. */
  id_declaracion: string | null;
  id_cobro: string | null;
  numero: string;
  fecha: string;
  usa: string;
}

async function huecos(manager: EntityManager, alumno: string): Promise<Hueco[]> {
  const filas = (await manager.query(
    `SELECT fecha::text, falta::numeric(12,2)::text AS falta FROM contabilidad.fn_saldo_sin_respaldo($1) ORDER BY 1`,
    [alumno],
  )) as Array<{ fecha: string; falta: string }>;
  return filas.map(({ fecha, falta }) => ({ fecha, falta: aCentavos(falta) }));
}

const huecoA = (dia: string, lista: Hueco[]): number => lista.filter(({ fecha }) => fecha <= dia).at(-1)?.falta ?? 0;

/**
 * Lo que una clase o un cobro sin check ya pagaron con saldo a favor sigue teniendo de dónde salir. Un hueco que ya
 * estaba no impide nada: solo cuenta lo que esta operación le quita. Requiere al alumno bloqueado.
 */
async function exigirRespaldo(
  manager: EntityManager,
  alumno: string,
  antes: Hueco[],
  { soloTotal = false, revisa = true } = {},
): Promise<void> {
  const despues = await huecos(manager, alumno);
  const faltan = [...new Set([...antes, ...despues].map(({ fecha }) => fecha))]
    .sort()
    .slice(soloTotal ? -1 : 0)
    .map((fecha) => ({ fecha, falta: huecoA(fecha, despues) - huecoA(fecha, antes) }))
    .filter(({ falta }) => falta > 0);
  if (!faltan.length) return;
  const promesas = (await manager.query(
    `SELECT id_declaracion::text, id_cobro::text, numero, fecha::text, usa::numeric(12,2)::text FROM (
       SELECT id_declaracion, NULL::bigint AS id_cobro, numero, fecha, sin_anticipo AS usa FROM contabilidad.fn_saldo_declarado($1) WHERE sin_anticipo > 0
       UNION ALL SELECT NULL, id_cobro, numero, fecha, saldo_a_favor FROM contabilidad.cobro_caja
                  WHERE id_estudiante = $1 AND saldo_a_favor > 0 AND estado IN ('POR_REVISAR', 'OBSERVADO')) x
      ORDER BY id_cobro IS NOT NULL, fecha DESC, id_declaracion DESC, id_cobro DESC`,
    [alumno],
  )) as Promesa[];
  // Las clases y las últimas primero, hasta juntar lo que falta: las demás siguen cubiertas.
  const elegidas = new Set<Promesa>();
  for (const { fecha, falta } of faltan) {
    let resta = falta - [...elegidas].reduce((suma, { usa }) => suma + aCentavos(usa), 0);
    for (const promesa of promesas) {
      if (resta <= 0) break;
      if (promesa.fecha > fecha || elegidas.has(promesa)) continue;
      elegidas.add(promesa);
      resta -= aCentavos(promesa.usa);
    }
  }
  if (!elegidas.size) return;
  const todas = [...elegidas];
  const clases = todas.flatMap(({ id_declaracion, numero }) => (id_declaracion ? [{ id_declaracion, numero }] : []));
  const cobros = todas.flatMap(({ id_cobro, numero }) => (id_cobro ? [{ id: id_cobro, numero }] : []));
  const numeros = todas.map(({ numero }) => numero).join(', ');
  const mayor = aImporte(Math.max(...faltan.map(({ falta }) => falta)));
  const [la, corrija] =
    todas.length > 1 ? [cobros.length ? 'los' : 'las', 'corrijan'] : [clases.length ? 'la' : 'lo', 'corrija'];
  throw conflicto(
    'SALDO_YA_DECLARADO',
    `Bs ${mayor} de este dinero ya se usaron en ${numeros}: ${
      revisa
        ? `obsérva${la} primero para que se ${corrija} a «debe».`
        : `avisa a contabilidad para que ${la} observe y se ${corrija} a «debe». Después lo intentas otra vez.`
    }`,
    { clases, ...(cobros.length && { cobros }) },
  );
}

/** Deshacer o corregir un cobro sin dejar a una clase declarada sin su dinero. Quien no `revisa` no puede observarla: se le dice a quién avisar. */
export async function conRespaldo<T>(
  manager: EntityManager,
  alumno: string | null,
  revisa: boolean,
  trabajo: () => Promise<T>,
): Promise<T> {
  if (!alumno) return trabajo();
  const antes = await huecos(manager, alumno);
  const hecho = await trabajo();
  await exigirRespaldo(manager, alumno, antes, { revisa });
  return hecho;
}

interface Visto {
  alumno: string;
  huecos: Hueco[];
  /** Una clase que se devuelve recupera las mismas partidas que gastó, aunque sean de después: solo importa el total. */
  soloTotal: boolean;
}

/**
 * Lo mismo al revertir el asiento de un cobro, un recibo o una clase, por la ruta que sea. El de un asiento
 * a mano sí se puede quitar: se avisa al confirmar la clase, y contabilidad le quita ese saldo. Se registra después de `ReversionService`: primero sus bloqueos y sus motivos para impedirlo.
 */
export const RESPALDO_AL_ANULAR: GanchoAnulacion = {
  async antes(manager, idTransaccion) {
    // Vacío para los demás: una operación puede revertir varios asientos y este dato es de cada uno.
    const documento = await documentoDelAsiento(manager, idTransaccion);
    const filas = (await manager.query(
      `SELECT DISTINCT p.id_estudiante::text AS alumno,
              EXISTS (SELECT 1 FROM contabilidad.declaracion_cobro d WHERE d.id_transaccion = p.id_transaccion) AS "soloTotal"
         FROM contabilidad.partida_abierta p WHERE p.id_transaccion = $1 AND p.id_estudiante IS NOT NULL AND $2 ORDER BY 1`,
      [idTransaccion, documento !== undefined],
    )) as Array<Omit<Visto, 'huecos'>>;
    if (filas.length) {
      await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
      await bloquearAlumnos(
        manager,
        filas.map(({ alumno }) => alumno),
      );
    }
    const vistos: Visto[] = [];
    for (const fila of filas) vistos.push({ ...fila, huecos: await huecos(manager, fila.alumno) });
    await manager.query(`SELECT set_config('cpa.saldo_antes', $1, true)`, [JSON.stringify(vistos)]);
  },

  async despues(manager) {
    const [{ antes }] = (await manager.query(`SELECT current_setting('cpa.saldo_antes', true) AS antes`)) as Array<{
      antes: string | null;
    }>;
    for (const visto of JSON.parse(antes || '[]') as Visto[]) {
      await exigirRespaldo(manager, visto.alumno, visto.huecos, { soloTotal: visto.soloTotal });
    }
  },
};
