import { conflicto, Db } from '../cobros.comun';
import { normalizarReferencia } from '../../contabilidad/conciliacion/texto';

/**
 * ¿Ese pago por QR ya está en un extracto? `true` si aparece su comprobante; `false` si hay extracto de
 * ese día y no está; `null` si todavía no hay extracto, o no hubo QR.
 */
export async function enBanco(
  db: Db,
  documentos: Array<{ fecha: string; referencias: string[] }>,
): Promise<Array<boolean | null>> {
  if (!documentos.some(({ referencias }) => referencias.length)) return documentos.map(() => null);
  const buscadas = [...new Set(documentos.flatMap(({ referencias }) => referencias.map(normalizarReferencia)))];
  const fechas = [...new Set(documentos.map(({ fecha }) => fecha))];
  const DE_QR = `SELECT l.id_cuenta_bancaria FROM contabilidad.cuenta_bancaria_libro l
    JOIN contabilidad.configuracion_cuenta_operativa o USING (id_cuenta) WHERE o.codigo = 'CANAL_COBRO_QR'`;
  const [vistas, cubiertas] = (await Promise.all([
    db.query(
      `SELECT DISTINCT x.referencia FROM (
         SELECT regexp_replace(regexp_replace(upper(m.referencia), '[^A-Z0-9]', '', 'g'), '^0+', '') AS referencia FROM contabilidad.movimiento_banco m
          WHERE m.vigente AND m.importe > 0 AND m.id_cuenta_bancaria IN (${DE_QR})) x WHERE x.referencia = ANY ($1::text[]) AND x.referencia <> ''`,
      [buscadas],
    ),
    db.query(
      `SELECT f::text AS fecha FROM unnest($1::date[]) f WHERE EXISTS (SELECT 1 FROM contabilidad.extracto_bancario e
         WHERE e.estado = 'VIGENTE' AND f BETWEEN e.desde AND e.hasta AND e.id_cuenta_bancaria IN (${DE_QR}))`,
      [fechas],
    ),
  ])) as [Array<{ referencia: string }>, Array<{ fecha: string }>];
  const enExtracto = new Set(vistas.map(({ referencia }) => referencia));
  const conExtracto = new Set(cubiertas.map(({ fecha }) => fecha));
  return documentos.map(({ fecha, referencias }) => {
    if (!referencias.length) return null;
    if (referencias.every((referencia) => enExtracto.has(normalizarReferencia(referencia)))) return true;
    return conExtracto.has(fecha) ? false : null;
  });
}

/** El extracto de ese día ya está y el pago no: no llegó, o su referencia está mal anotada. */
export const qrSinBanco = (numero: string, referencias: string[]) =>
  conflicto(
    'QR_NO_ESTA_EN_EL_BANCO',
    `El QR ${referencias.join(', ')} de ${numero} no está en el extracto de ese día. Obsérvalo para que se corrija.`,
  );
