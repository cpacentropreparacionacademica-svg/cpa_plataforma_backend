import { conflicto, Db } from '../cobros.comun';
import { normalizarReferencia } from '../../contabilidad/conciliacion/texto';
import { normalizarReferencia as llaveDelPago } from '../dominio/cuadre';

export interface PagoDeDocumento {
  fecha: string;
  referencias: string[];
}

const DE_QR = `SELECT l.id_cuenta_bancaria FROM contabilidad.cuenta_bancaria_libro l
  JOIN contabilidad.configuracion_cuenta_operativa o USING (id_cuenta) WHERE o.codigo = 'CANAL_COBRO_QR'`;

/** Los días en que se pudo hacer cada pago: los de todos los documentos entre los que se repartió. */
const DIAS = `SELECT q.referencia, json_agg(DISTINCT x.fecha::text) AS fechas
  FROM contabilidad.pago_qr_parte q CROSS JOIN LATERAL (
    SELECT d.fecha FROM contabilidad.declaracion_cobro d WHERE d.numero = q.documento
    UNION ALL SELECT k.fecha_venta FROM contabilidad.paquete_alumno k WHERE k.numero = q.documento
    UNION ALL SELECT c.fecha FROM contabilidad.cobro_caja c WHERE c.numero = q.documento
    UNION ALL SELECT r.fecha FROM contabilidad.recibo_cobro r WHERE r.numero = q.documento) x
 WHERE q.referencia = ANY ($1::text[]) GROUP BY 1`;

/**
 * ¿Ese pago por QR ya está en un extracto? `true` si aparece su comprobante; `false` si hay extracto de
 * ese día y no está; `null` si todavía no hay extracto, o no hubo QR. Si el pago cubre documentos de varios
 * días, pudo llegar en cualquiera: solo falta si hay extracto de todos.
 */
export async function enBanco(db: Db, documentos: PagoDeDocumento[]): Promise<Array<boolean | null>> {
  const todas = documentos.flatMap(({ referencias }) => referencias);
  if (!todas.length) return documentos.map(() => null);
  const [vistas, repartidos] = (await Promise.all([
    db.query(
      `SELECT DISTINCT x.referencia FROM (
         SELECT regexp_replace(regexp_replace(upper(m.referencia), '[^A-Z0-9]', '', 'g'), '^0+', '') AS referencia FROM contabilidad.movimiento_banco m
          WHERE m.vigente AND m.importe > 0 AND m.id_cuenta_bancaria IN (${DE_QR})) x WHERE x.referencia = ANY ($1::text[]) AND x.referencia <> ''`,
      [[...new Set(todas.map(normalizarReferencia))]],
    ),
    db.query(DIAS, [[...new Set(todas.map(llaveDelPago))]]),
  ])) as [Array<{ referencia: string }>, Array<{ referencia: string; fechas: string[] }>];
  const enExtracto = new Set(vistas.map(({ referencia }) => referencia));
  const diasDe = new Map(repartidos.map(({ referencia, fechas }) => [referencia, fechas]));
  const fechas = new Set([...documentos.map(({ fecha }) => fecha), ...[...diasDe.values()].flat()]);
  const cubiertas = (await db.query(
    `SELECT f::text AS fecha FROM unnest($1::date[]) f WHERE EXISTS (SELECT 1 FROM contabilidad.extracto_bancario e
       WHERE e.estado = 'VIGENTE' AND f BETWEEN e.desde AND e.hasta AND e.id_cuenta_bancaria IN (${DE_QR}))`,
    [[...fechas]],
  )) as Array<{ fecha: string }>;
  const conExtracto = new Set(cubiertas.map(({ fecha }) => fecha));
  return documentos.map(({ fecha, referencias }) => {
    if (!referencias.length) return null;
    const ausentes = referencias.filter((referencia) => !enExtracto.has(normalizarReferencia(referencia)));
    if (!ausentes.length) return true;
    const noLlego = (referencia: string) =>
      [fecha, ...(diasDe.get(llaveDelPago(referencia)) ?? [])].every((dia) => conExtracto.has(dia));
    return ausentes.some(noLlego) ? false : null;
  });
}

/** Los comprobantes con los que se pagó algo por QR. */
export const comprobantes = (partes: Array<{ qr: string; referencia_qr: string | null }>): string[] =>
  partes.flatMap(({ qr, referencia_qr }) => (Number(qr) > 0 && referencia_qr ? [referencia_qr] : []));

/**
 * El extracto de ese día ya está y el pago no: no llegó, o su referencia está mal anotada. Lo exige todo lo
 * que lleva un QR a los libros, solo o entre varios.
 */
export async function exigirEnBanco(
  db: Db,
  numero: string,
  pago: PagoDeDocumento,
  salida = 'Obsérvalo para que se corrija.',
): Promise<void> {
  if ((await enBanco(db, [pago]))[0] !== false) return;
  throw conflicto(
    'QR_NO_ESTA_EN_EL_BANCO',
    `El QR ${pago.referencias.join(', ')} de ${numero} no está en el extracto de ese día. ${salida}`,
  );
}
