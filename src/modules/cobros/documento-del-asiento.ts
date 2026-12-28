import type { Db } from './cobros.comun';

export type TipoDocumento =
  | 'COBRO'
  | 'REBAJA'
  | 'CASTIGO'
  | 'HORAS_A_FAVOR'
  | 'DECLARACION'
  | 'PAQUETE'
  | 'VENCIMIENTO'
  | 'RECIBO'
  | 'DEVOLUCION'
  | 'DEVENGO'
  | 'PAGO';

export interface Documento {
  tipo: TipoDocumento;
  id: string;
  numero: string;
}

/** De qué documento es un asiento. El cobro va primero: sus paquetes y sus rebajas comparten el suyo. */
export async function documentoDelAsiento(db: Db, idTransaccion: string): Promise<Documento | undefined> {
  const [documento] = (await db.query(
    `SELECT tipo, id::text, numero FROM (
       SELECT 1 AS orden, 'COBRO' AS tipo, id_cobro AS id, numero FROM contabilidad.cobro_caja WHERE id_transaccion = $1
       UNION ALL SELECT 2, 'REBAJA', id_rebaja, numero FROM contabilidad.rebaja_deuda WHERE id_transaccion = $1
       UNION ALL SELECT 2, 'CASTIGO', id_castigo, numero FROM contabilidad.castigo_deuda WHERE id_transaccion = $1
       UNION ALL SELECT 1, 'HORAS_A_FAVOR', id_horas_a_favor, numero FROM contabilidad.horas_a_favor WHERE id_transaccion = $1
       UNION ALL SELECT 2, 'DECLARACION', id_declaracion, numero FROM contabilidad.declaracion_cobro WHERE id_transaccion = $1
       UNION ALL SELECT 2, 'PAQUETE', id_paquete_alumno, numero FROM contabilidad.paquete_alumno WHERE id_transaccion = $1
       UNION ALL SELECT 2, 'VENCIMIENTO', p.id_paquete_alumno, p.numero FROM contabilidad.paquete_movimiento k
                   JOIN contabilidad.paquete_alumno p USING (id_paquete_alumno) WHERE k.id_transaccion = $1 AND k.tipo = 'VENCIMIENTO'
       UNION ALL SELECT 2, 'RECIBO', id_recibo, numero FROM contabilidad.recibo_cobro WHERE id_transaccion = $1
       UNION ALL SELECT 2, 'DEVOLUCION', id_devolucion, numero FROM contabilidad.devolucion_saldo WHERE id_transaccion = $1
       UNION ALL SELECT 2, 'DEVENGO', id_pago_tutor, numero FROM contabilidad.pago_tutor WHERE id_transaccion_devengo = $1
       UNION ALL SELECT 2, 'PAGO', id_pago_tutor, numero FROM contabilidad.pago_tutor WHERE id_transaccion_pago = $1) x
      ORDER BY orden LIMIT 1`,
    [idTransaccion],
  )) as Documento[];
  return documento;
}
