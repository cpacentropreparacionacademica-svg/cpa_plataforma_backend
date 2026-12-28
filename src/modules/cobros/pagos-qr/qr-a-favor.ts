import type { EntityManager } from 'typeorm';
import { aCentavos } from '../../agenda/dominio/dinero';
import { bloquearAlumnos, hoyDe, regla, siguienteNumero } from '../cobros.comun';
import { llaveDelPago } from '../dominio/cuadre';
import { asignarQr, soltarQr } from './reparto-qr';

/** De quién es el dinero de un documento, y el comprobante como se escribió. */
const TITULAR = `SELECT id_estudiante::text AS alumno, referencia_qr AS escrita FROM (
    SELECT id_estudiante, referencia_qr FROM contabilidad.cobro_caja WHERE numero = $1
    UNION ALL SELECT id_estudiante, referencia_qr FROM contabilidad.paquete_alumno WHERE numero = $1
    UNION ALL SELECT id_estudiante, referencia_qr FROM contabilidad.recibo_cobro WHERE numero = $1
    UNION ALL SELECT a.id_estudiante, a.referencia_qr FROM contabilidad.declaracion_cobro d
                JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version) WHERE d.numero = $1 AND d.id_inscripcion IS NOT NULL) x`;

/**
 * Lo pagado por QR está en el banco. Al anular el documento, su parte se suelta; o, si se pide, queda a favor del alumno en
 * un cobro nuevo con el mismo comprobante, que espera el check. De ahí se usa o se le devuelve en efectivo, y entonces sí
 * sale de una caja. Requiere el documento ya anulado.
 */
export async function soltarQrAnulado(
  manager: EntityManager,
  numero: string,
  idPersona: string,
  { qr_a_favor }: { qr_a_favor?: unknown } = {},
): Promise<void> {
  if (qr_a_favor !== true) return soltarQr(manager, [numero]);
  const partes = (await manager.query(
    `SELECT p.referencia, p.importe::text, CASE WHEN q.monto_escrito THEN q.monto::text END AS total
       FROM contabilidad.pago_qr_parte p JOIN contabilidad.pago_qr q USING (referencia) WHERE p.documento = $1 ORDER BY 1`,
    [numero],
  )) as Array<{ referencia: string; importe: string; total: string | null }>;
  if (!partes.length) {
    throw regla('REGLA_NO_CUMPLIDA', 'qr_a_favor', `${numero} no se pagó por QR: no hay nada que dejar a favor.`);
  }
  const [{ alumno, escrita }] = (await manager.query(TITULAR, [numero])) as Array<
    Record<'alumno' | 'escrita', string | null>
  >;
  if (!alumno) {
    const mensaje = `${numero} no tiene alumno: no hay a favor de quién dejar lo pagado por QR.`;
    throw regla('REGLA_NO_CUMPLIDA', 'qr_a_favor', mensaje);
  }
  await bloquearAlumnos(manager, [alumno]);
  await soltarQr(manager, [numero]);
  const fecha = await hoyDe(manager);
  await manager.query(`SELECT contabilidad.fn_exigir_periodo_abierto($1::date)`, [fecha]);
  for (const { referencia, importe, total } of partes) {
    const comprobante = escrita && llaveDelPago(escrita) === referencia ? escrita : referencia;
    const nuevo = await siguienteNumero(manager, 'CB', fecha);
    const [{ id }] = (await manager.query(
      `INSERT INTO contabilidad.cobro_caja (numero, id_estudiante, fecha, total, qr, referencia_qr, observacion, id_usuario_creador)
       VALUES ($1, $2, $3, $4, $4, $5, $6, $7) RETURNING id_cobro::text AS id`,
      [nuevo, alumno, fecha, importe, comprobante, `Quedó a su favor al anular ${numero}`, idPersona],
    )) as Array<{ id: string }>;
    await manager.query(
      `INSERT INTO contabilidad.cobro_caja_renglon (id_cobro, version, orden, tipo, concepto, importe) VALUES ($1, 1, 0, 'ANTICIPO', $2, $3)`,
      [id, `Lo pagado por QR en ${numero}`, importe],
    );
    await asignarQr(manager, nuevo, idPersona, [{ referencia: comprobante, importe: aCentavos(importe), total }]);
  }
}
