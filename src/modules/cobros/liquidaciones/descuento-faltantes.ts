import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { Db, regla } from '../cobros.comun';

/**
 * Descontar del pago el efectivo que al tutor le faltó entregar: hasta lo que falta, y no con una
 * fecha anterior a ese faltante. Se cubre primero lo más antiguo, igual que en el mayor.
 */
export async function exigirDescuentoPosible(
  db: Db,
  idTutor: string,
  { descuento, total, fecha }: { descuento: number; total: number; fecha: string },
): Promise<void> {
  if (!descuento) return;
  const faltantes = (await db.query(
    `SELECT fecha::text, saldo::text FROM contabilidad.partida_abierta
      WHERE entidad_tipo = 'TUTOR_CXC' AND id_tutor = $1 AND saldo > 0 ORDER BY fecha, id_partida`,
    [idTutor],
  )) as Array<{ fecha: string; saldo: string }>;
  const hasta = Math.min(
    total,
    faltantes.reduce((suma, { saldo }) => suma + aCentavos(saldo), 0),
  );
  if (descuento > hasta) {
    throw regla(
      'REGLA_NO_CUMPLIDA',
      'descuento_faltantes',
      `Se pueden descontar hasta Bs ${aImporte(hasta)}: es lo que falta entregar.`,
    );
  }
  let queda = descuento;
  for (const { fecha: desde, saldo } of faltantes) {
    if (queda <= 0) return;
    if (desde > fecha) {
      throw regla('FECHA_INVALIDA', 'fecha', `El faltante que se descuenta es del ${desde}: paga ese día o después.`);
    }
    queda -= aCentavos(saldo);
  }
}
