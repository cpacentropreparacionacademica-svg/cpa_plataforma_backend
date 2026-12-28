import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import type { GanchoAnulacion } from '../../contabilidad/asiento/anulacion.service';
import { conflicto, Db } from '../cobros.comun';

/** En qué se reparte lo que costaron las horas que quedan. */
export interface Reparto {
  id_partida: string | null;
  /** Baja primero lo que todavía debe por el paquete. */
  a_deuda: string;
  /** Lo que se le rebajó o castigó: no es dinero, y no se le devuelve. */
  perdonado: string;
  /** Lo que pagó de verdad. */
  a_favor: string;
  /** Cobros, rebajas y castigos de esa deuda que alguien tiene que resolver antes. */
  pendientes: Array<{ tipo: 'COBRO' | 'REBAJA' | 'CASTIGO'; id: string; numero: string }>;
}

/** Requiere al alumno bloqueado para decidir con él; sin eso, solo informa. */
export async function repartir(db: Db, idPaquete: string, valor: string): Promise<Reparto> {
  const [deuda] = (await db.query(
    `SELECT d.id_partida::text, d.saldo::numeric(12,2)::text,
            GREATEST(d.perdonado - d.recuperado - COALESCE((SELECT SUM(h.perdonado) FROM contabilidad.horas_a_favor h
              WHERE h.id_paquete_alumno = $1 AND h.estado = 'APROBADO'), 0), 0)::numeric(12,2)::text AS perdonado
       FROM contabilidad.fn_deuda_de_paquete($1) d`,
    [idPaquete],
  )) as Array<{ id_partida: string; saldo: string; perdonado: string }>;
  if (!deuda) return { id_partida: null, a_deuda: '0.00', perdonado: '0.00', a_favor: valor, pendientes: [] };
  const pendientes = (await db.query(
    `SELECT tipo, id::text, numero FROM (
       SELECT 'COBRO' AS tipo, c.id_cobro AS id, c.numero FROM contabilidad.cobro_caja c WHERE c.estado IN ('POR_REVISAR', 'OBSERVADO')
          AND EXISTS (SELECT 1 FROM contabilidad.cobro_caja_renglon r WHERE r.id_cobro = c.id_cobro AND r.version = c.version
                AND (r.id_partida = $1 OR r.id_castigo IN (SELECT d.id_castigo FROM contabilidad.castigo_deuda_detalle d WHERE d.id_partida = $1)))
       UNION ALL SELECT 'REBAJA', id_rebaja, numero FROM contabilidad.rebaja_deuda WHERE id_partida = $1 AND estado IN ('POR_AUTORIZAR', 'POR_REVISAR')
       UNION ALL SELECT 'CASTIGO', g.id_castigo, g.numero FROM contabilidad.castigo_deuda g JOIN contabilidad.castigo_deuda_detalle d USING (id_castigo)
                  WHERE d.id_partida = $1 AND g.estado = 'PROPUESTO') x ORDER BY tipo, id`,
    [deuda.id_partida],
  )) as Reparto['pendientes'];
  const perdonado = Math.min(aCentavos(deuda.perdonado), aCentavos(valor));
  const aDeuda = Math.min(aCentavos(deuda.saldo), aCentavos(valor) - perdonado);
  return {
    ...{ id_partida: deuda.id_partida, pendientes, a_deuda: aImporte(aDeuda), perdonado: aImporte(perdonado) },
    a_favor: aImporte(aCentavos(valor) - perdonado - aDeuda),
  };
}

const QUE_FALTA = {
  COBRO: (numero: string) => `el cobro ${numero} no tiene el check`,
  REBAJA: (numero: string) => `la rebaja ${numero} espera`,
  CASTIGO: (numero: string) => `el castigo ${numero} espera a dirección`,
};

/** El reparto, si ya se sabe cuánto de esas horas se pagó. */
export async function exigirReparto(
  db: Db,
  { id, numero }: { id: string; numero: string },
  valor: string,
): Promise<Reparto> {
  const reparto = await repartir(db, id, valor);
  const { pendientes, perdonado } = reparto;
  if (pendientes.length) {
    const falta = pendientes.map((uno) => QUE_FALTA[uno.tipo](uno.numero)).join(', ');
    throw conflicto(
      'DEUDA_SIN_RESOLVER',
      `Todavía no se sabe cuánto pagó de ${numero}: ${falta}. Resuélvelo o anúlalo primero.`,
      { pendientes },
    );
  }
  if (aCentavos(perdonado) === aCentavos(valor)) {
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
          UNION SELECT c.id_estudiante FROM contabilidad.cobro_caja c WHERE c.id_transaccion = $1)`,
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
