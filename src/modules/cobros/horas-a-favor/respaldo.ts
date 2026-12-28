import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import type { GanchoAnulacion } from '../../contabilidad/asiento/anulacion.service';
import { conflicto, Db } from '../cobros.comun';
import { CLASES_SIN_CERRAR } from '../paquetes/clases-sin-cerrar';

/** Un cobro, una rebaja o un castigo de esa deuda que alguien tiene que resolver antes. */
export interface Pendiente {
  /** `CONTABILIDAD`, sin número: algo que quien mira no puede ver. */
  tipo: 'COBRO' | 'REBAJA' | 'CASTIGO' | 'CONTABILIDAD';
  id: string | null;
  numero: string | null;
}

/** En qué se reparte lo que costaron las horas que quedan. */
export interface Previsto {
  /** Baja primero lo que todavía debe por el paquete. */
  a_deuda: string;
  /** Lo que se le rebajó o castigó: no es dinero, y no se le devuelve. */
  perdonado: string;
  /** Lo que pagó de verdad. */
  a_favor: string;
  pendientes: Pendiente[];
}

export interface Reparto extends Previsto {
  id_partida: string | null;
}

interface Libre {
  id: string;
  /** Lo que costaron las horas que quedan. */
  valor: string;
}

/** Requiere al alumno bloqueado para decidir con él; sin eso, solo informa. Una consulta para todos. */
async function repartos(db: Db, paquetes: Libre[]): Promise<Map<string, Reparto>> {
  if (!paquetes.length) return new Map();
  const filas = (await db.query(
    `SELECT x.id::text, x.valor, d.id_partida::text, COALESCE(d.saldo, 0)::numeric(12,2)::text AS saldo,
            GREATEST(COALESCE(d.perdonado - d.recuperado, 0) - COALESCE((SELECT SUM(h.perdonado) FROM contabilidad.horas_a_favor h
              WHERE h.id_paquete_alumno = x.id AND h.estado = 'APROBADO'), 0), 0)::numeric(12,2)::text AS perdonado,
            (SELECT COALESCE(json_agg(json_build_object('tipo', y.tipo, 'id', y.id::text, 'numero', y.numero) ORDER BY y.tipo, y.id), '[]') FROM (
               SELECT 'COBRO' AS tipo, c.id_cobro AS id, c.numero FROM contabilidad.cobro_caja c WHERE c.estado IN ('POR_REVISAR', 'OBSERVADO')
                  AND EXISTS (SELECT 1 FROM contabilidad.cobro_caja_renglon r WHERE r.id_cobro = c.id_cobro AND r.version = c.version
                        AND (r.id_partida = d.id_partida
                          OR r.id_castigo IN (SELECT g.id_castigo FROM contabilidad.castigo_deuda_detalle g WHERE g.id_partida = d.id_partida)))
               UNION ALL SELECT 'REBAJA', id_rebaja, numero FROM contabilidad.rebaja_deuda
                          WHERE id_partida = d.id_partida AND estado IN ('POR_AUTORIZAR', 'POR_REVISAR')
               UNION ALL SELECT 'CASTIGO', g.id_castigo, g.numero FROM contabilidad.castigo_deuda g JOIN contabilidad.castigo_deuda_detalle e USING (id_castigo)
                          WHERE e.id_partida = d.id_partida AND g.estado = 'PROPUESTO') y) AS pendientes
       FROM unnest($1::bigint[], $2::text[]) AS x(id, valor) LEFT JOIN LATERAL contabilidad.fn_deuda_de_paquete(x.id) d ON true`,
    [paquetes.map(({ id }) => id), paquetes.map(({ valor }) => valor)],
  )) as Array<Libre & { id_partida: string | null; saldo: string; perdonado: string; pendientes: Pendiente[] }>;
  return new Map(filas.map(({ id, ...fila }) => [id, partir(fila)]));
}

function partir(fila: Omit<Libre, 'id'> & Omit<Reparto, 'a_deuda' | 'a_favor'> & { saldo: string }): Reparto {
  const { id_partida, pendientes } = fila;
  const valor = aCentavos(fila.valor);
  const perdonado = Math.min(aCentavos(fila.perdonado), valor);
  const aDeuda = Math.min(aCentavos(fila.saldo), valor - perdonado);
  return {
    ...{ id_partida, pendientes, a_deuda: aImporte(aDeuda), perdonado: aImporte(perdonado) },
    a_favor: aImporte(valor - perdonado - aDeuda),
  };
}

/** Un castigo propuesto solo lo ve quien revisa: a los demás se les dice que contabilidad tiene algo pendiente. */
const paraQuienMira = (pendientes: Pendiente[], revisa: boolean): Pendiente[] =>
  pendientes.map((uno) =>
    revisa || uno.tipo !== 'CASTIGO' ? uno : { tipo: 'CONTABILIDAD' as const, id: null, numero: null },
  );

const comoPrevisto = ({ a_deuda, perdonado, a_favor, pendientes }: Reparto, revisa: boolean): Previsto => ({
  ...{ a_deuda, perdonado, a_favor },
  pendientes: paraQuienMira(pendientes, revisa),
});

/** Cómo quedaría un pedido que espera el check. */
export async function previstoDe(db: Db, idPaquete: string, valor: string, revisa: boolean): Promise<Previsto> {
  return comoPrevisto((await repartos(db, [{ id: idPaquete, valor }])).get(idPaquete)!, revisa);
}

/**
 * Cómo quedaría si se pidiera ahora, por paquete. El que no está no se puede pasar: sin confirmar, sin horas libres, ya
 * pedido, con una clase dada sin cerrar o con todo perdonado. Solo informa; al pedirlo se vuelve a mirar.
 */
export async function previstos(
  db: Db,
  { alumno = null, paquete = null }: { alumno?: string | null; paquete?: string | null },
  revisa: boolean,
): Promise<Map<string, Previsto>> {
  const libres = (await db.query(
    `SELECT id::text, valor::text FROM (
       SELECT p.id_paquete_alumno AS id, contabilidad.fn_paquete_valor(p.precio, p.minutos, p.reservados + p.usados + p.vencidos,
                p.valor_usado + p.valor_reservado, p.minutos - p.reservados - p.usados - p.vencidos)::numeric(12,2) AS valor
         FROM contabilidad.paquete_alumno p
        WHERE (p.id_estudiante = $1::bigint OR p.id_paquete_alumno = $2::bigint) AND p.estado = 'VIGENTE'
          AND p.minutos > p.reservados + p.usados + p.vencidos
          AND NOT EXISTS (SELECT 1 FROM contabilidad.horas_a_favor h WHERE h.id_paquete_alumno = p.id_paquete_alumno AND h.estado = 'PROPUESTO')
          AND NOT EXISTS (SELECT 1 ${CLASES_SIN_CERRAR('p')})) x WHERE valor > 0`,
    [alumno, paquete],
  )) as Libre[];
  const todos = await repartos(db, libres);
  return new Map(
    libres
      .filter(({ id, valor }) => {
        const { perdonado, pendientes } = todos.get(id)!;
        return pendientes.length > 0 || aCentavos(perdonado) < aCentavos(valor);
      })
      .map(({ id }) => [id, comoPrevisto(todos.get(id)!, revisa)]),
  );
}

const QUE_FALTA = {
  COBRO: (numero: string | null) => `el cobro ${numero} no tiene el check`,
  REBAJA: (numero: string | null) => `la rebaja ${numero} espera`,
  CASTIGO: (numero: string | null) => `el castigo ${numero} espera a dirección`,
  CONTABILIDAD: () => 'contabilidad tiene algo pendiente de esa deuda',
};

/** El reparto, si ya se sabe cuánto de esas horas se pagó. */
export async function exigirReparto(
  db: Db,
  { id, numero }: { id: string; numero: string },
  valor: string,
  revisa: boolean,
): Promise<Reparto> {
  const reparto = (await repartos(db, [{ id, valor }])).get(id)!;
  const pendientes = paraQuienMira(reparto.pendientes, revisa);
  if (pendientes.length) {
    const falta = pendientes.map((uno) => QUE_FALTA[uno.tipo](uno.numero)).join(', ');
    throw conflicto(
      'DEUDA_SIN_RESOLVER',
      `Todavía no se sabe cuánto pagó de ${numero}: ${falta}. Resuélvelo o anúlalo primero.`,
      { pendientes },
    );
  }
  if (aCentavos(reparto.perdonado) === aCentavos(valor)) {
    throw conflicto(
      'HORAS_SIN_PAGAR',
      `Las horas que quedan de ${numero} no se pagaron: se le perdonaron. No hay dinero que dejar a su favor.`,
    );
  }
  return reparto;
}

/**
 * Si unas horas ya pasaron a favor, no se deshace el cobro, la rebaja ni el castigo que las respalda, por la ruta que
 * sea. Va después de `ReversionService`: el documento ya quedó anulado.
 */
export const HORAS_CON_RESPALDO: GanchoAnulacion = {
  antes: () => Promise.resolve(),
  async despues(manager, idTransaccion) {
    const [sin] = (await manager.query(
      `SELECT q.numero, v.numeros FROM contabilidad.v_horas_a_favor_sin_respaldo v JOIN contabilidad.paquete_alumno q USING (id_paquete_alumno)
        WHERE q.id_estudiante IN (
          SELECT p.id_estudiante FROM contabilidad.partida_aplicacion a JOIN contabilidad.partida_abierta p USING (id_partida) WHERE a.id_transaccion = $1
          UNION SELECT c.id_estudiante FROM contabilidad.cobro_caja c WHERE c.id_transaccion = $1
          -- Dos entregas del mismo paquete se deshacen en orden: la última primero.
          UNION SELECT h.id_estudiante FROM contabilidad.horas_a_favor h WHERE h.id_transaccion = $1)`,
      [idTransaccion],
    )) as Array<{ numero: string; numeros: string }>;
    if (!sin) return;
    throw conflicto(
      'HORAS_YA_A_FAVOR',
      `Las horas que quedaban de ${sin.numero} ya pasaron a favor contando con esto. Revierte primero ${sin.numeros}.`,
      { horas_a_favor: sin.numeros.split(', ') },
    );
  },
};
