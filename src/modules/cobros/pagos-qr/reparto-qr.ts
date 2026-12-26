import { HttpStatus } from '@nestjs/common';
import { DetalleError, detalleDeError, ErrorNegocio } from '../../../common/errors/error-negocio';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { leerCuentaDeAcceso } from '../../../common/permisos/permisos-efectivos';
import type { Db } from '../cobros.comun';
import { normalizarReferencia } from '../dominio/cuadre';

/** Lo que un documento usa de un pago por QR. */
export interface ParteQr {
  referencia: string;
  /** En centavos. */
  importe: number;
  /** De cuánto fue el pago entero. Solo hace falta si se reparte entre varios documentos. */
  total?: string | null;
  /** Qué alumno de la lista, para señalar el error. */
  index?: number;
}

interface Pago {
  monto: string;
  monto_escrito: boolean;
  asignado: string;
  documentos: string[];
}

/** De un pago, en centavos, lo que pide un documento. */
interface Pedido {
  clave: string;
  importe: number;
  total: number | null;
  index?: number;
}

/**
 * Reemplaza lo que este documento usa de sus pagos por QR. Un pago puede repartirse entre varios
 * documentos sin pasar nunca de lo que se pagó: los pagos se toman en orden, así que quien llega
 * segundo espera y cuenta lo del primero. La base lo vuelve a comprobar.
 */
export async function asignarQr(db: Db, documento: string, idPersona: string, partes: ParteQr[]): Promise<void> {
  const pedidos = agrupar(partes);
  const previas = await referenciasDe(db, [documento]);
  await bloquear(db, [...previas, ...pedidos.map(({ clave }) => clave)]);
  await soltar(db, [documento], previas);
  for (const pedido of pedidos) await asignar(db, documento, idPersona, pedido);
}

/** Un documento anulado, retirado o por corregir devuelve su parte; las de otros no cambian. */
export async function soltarQr(db: Db, documentos: string[]): Promise<void> {
  const referencias = await referenciasDe(db, documentos);
  await bloquear(db, referencias);
  await soltar(db, documentos, referencias);
}

/** Antes de leer un pago para cambiarlo. */
export async function bloquear(db: Db, referencias: string[]): Promise<void> {
  if (!referencias.length) return;
  await db.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('cpa.pago_qr:' || r, 0))
       FROM (SELECT DISTINCT unnest($1::text[]) COLLATE "C" AS r ORDER BY 1) x`,
    [referencias],
  );
}

export async function pagoDe(db: Db, clave: string): Promise<Pago | undefined> {
  const [pago] = (await db.query(
    `SELECT q.monto::text, q.monto_escrito, COALESCE(SUM(p.importe), 0)::numeric(12,2)::text AS asignado,
            COALESCE(array_agg(p.documento::text ORDER BY p.fecha_registro, p.documento) FILTER (WHERE p.documento IS NOT NULL), '{}') AS documentos
       FROM contabilidad.pago_qr q LEFT JOIN contabilidad.pago_qr_parte p USING (referencia)
      WHERE q.referencia = $1 GROUP BY q.referencia`,
    [clave],
  )) as Pago[];
  return pago;
}

/** Dentro de un documento la misma referencia es un solo uso: un padre que paga por dos hijos. */
function agrupar(partes: ParteQr[]): Pedido[] {
  const pedidos = new Map<string, Pedido>();
  for (const { referencia, importe, total: escrito, index } of partes) {
    if (!importe) continue;
    const clave = normalizarReferencia(referencia);
    const total = escrito === undefined || escrito === null ? null : aCentavos(escrito);
    const previo = pedidos.get(clave);
    if (previo && total !== null && previo.total !== null && total !== previo.total) {
      throw new ErrorNegocio(
        HttpStatus.CONFLICT,
        `Escribiste dos totales para el mismo pago por QR: Bs ${aImporte(previo.total)} y Bs ${aImporte(total)}.`,
        { code: 'QR_TOTAL_DISTINTO', field: 'qr_total', index, datos: { total: aImporte(previo.total) } },
      );
    }
    pedidos.set(clave, {
      clave,
      importe: (previo?.importe ?? 0) + importe,
      total: previo?.total ?? total,
      index: previo?.index ?? index,
    });
  }
  return [...pedidos.values()].sort((a, b) => (a.clave < b.clave ? -1 : 1));
}

async function asignar(db: Db, documento: string, idPersona: string, pedido: Pedido): Promise<void> {
  const { clave, importe, total, index } = pedido;
  const pago = await pagoDe(db, clave);
  if (!pago) {
    const monto = total ?? importe;
    if (monto < importe) throw excede(monto, 0, [], importe, index);
    await db.query(
      `INSERT INTO contabilidad.pago_qr (referencia, monto, monto_escrito, id_usuario_creador) VALUES ($1, $2, $3, $4)`,
      [clave, aImporte(monto), total !== null, idPersona],
    );
  } else {
    const [asignado, documentos] = [aCentavos(pago.asignado), pago.documentos];
    let monto = aCentavos(pago.monto);
    if (total !== null && total !== monto) {
      // Lo que alguien escribió no se cambia por otra declaración: lo corrige contabilidad, con el banco delante.
      if (pago.monto_escrito || total < asignado) {
        throw await rechazo(db, idPersona, distinto(monto, asignado, documentos, total, index));
      }
      await db.query(`UPDATE contabilidad.pago_qr SET monto = $2, monto_escrito = true WHERE referencia = $1`, [
        clave,
        aImporte(total),
      ]);
      monto = total;
    }
    if (monto === asignado) {
      throw await rechazo(db, idPersona, agotado(monto, documentos, pago.monto_escrito, index));
    }
    if (importe > monto - asignado) {
      throw await rechazo(db, idPersona, excede(monto, asignado, documentos, importe, index));
    }
  }
  await db.query(`INSERT INTO contabilidad.pago_qr_parte (referencia, documento, importe) VALUES ($1, $2, $3)`, [
    clave,
    documento,
    aImporte(importe),
  ]);
}

async function referenciasDe(db: Db, documentos: string[]): Promise<string[]> {
  const filas = (await db.query(
    `SELECT DISTINCT referencia FROM contabilidad.pago_qr_parte WHERE documento = ANY ($1::text[])`,
    [documentos],
  )) as Array<{ referencia: string }>;
  return filas.map(({ referencia }) => referencia);
}

async function soltar(db: Db, documentos: string[], referencias: string[]): Promise<void> {
  if (!referencias.length) return;
  await db.query(`DELETE FROM contabilidad.pago_qr_parte WHERE documento = ANY ($1::text[])`, [documentos]);
  await db.query(
    `DELETE FROM contabilidad.pago_qr q WHERE q.referencia = ANY ($1::text[])
        AND NOT EXISTS (SELECT 1 FROM contabilidad.pago_qr_parte p WHERE p.referencia = q.referencia)`,
    [referencias],
  );
}

/**
 * Con qué documentos se comparte un pago, y por cuánto, lo ve quien puede ver la bandeja. A los demás
 * se les dice que ese pago ya no alcanza y cuánto queda.
 */
async function rechazo(db: Db, idPersona: string, completo: ErrorNegocio): Promise<ErrorNegocio> {
  const { superUsuario, permisos } = await leerCuentaDeAcceso(db, idPersona);
  if (superUsuario || permisos.has('CONTABILIDAD.DECLARACION.READ')) return completo;
  const { code, field, index, disponible } = detalleDeError(completo, completo.getStatus()) as DetalleError & {
    disponible: string;
  };
  const mensaje =
    code === 'QR_TOTAL_DISTINTO'
      ? `Ese pago por QR está registrado con otro total. Quedan Bs ${disponible} por usar. Revisa el comprobante o consulta a contabilidad.`
      : `Ese pago por QR ya no alcanza: quedan Bs ${disponible}. Revisa el número y el total del comprobante, o consulta a contabilidad.`;
  return new ErrorNegocio(HttpStatus.CONFLICT, mensaje, { code, field, index, datos: { disponible } });
}

const datos = (monto: number, asignado: number, documentos: string[]) => ({
  total: aImporte(monto),
  asignado: aImporte(asignado),
  disponible: aImporte(monto - asignado),
  documentos,
});
const lista = (documentos: string[]) => documentos.join(', ');

const agotado = (monto: number, documentos: string[], escrito: boolean, index?: number) =>
  new ErrorNegocio(
    HttpStatus.CONFLICT,
    `Ese comprobante de QR ya está en ${lista(documentos)} y no le queda nada. ` +
      (escrito ? 'Revisa el número.' : 'Revisa el número o, si el pago fue mayor y se reparte, escribe su total.'),
    { code: 'REFERENCIA_QR_REPETIDA', field: 'referencia_qr', index, datos: datos(monto, monto, documentos) },
  );

const excede = (monto: number, asignado: number, documentos: string[], importe: number, index?: number) =>
  new ErrorNegocio(
    HttpStatus.CONFLICT,
    `Ese pago por QR fue de Bs ${aImporte(monto)}${documentos.length ? ` y ${lista(documentos)} ya usa Bs ${aImporte(asignado)}` : ''}: ` +
      `quedan Bs ${aImporte(monto - asignado)} y pusiste Bs ${aImporte(importe)}.`,
    { code: 'QR_EXCEDE_DISPONIBLE', field: 'qr', index, datos: datos(monto, asignado, documentos) },
  );

const distinto = (monto: number, asignado: number, documentos: string[], escrito: number, index?: number) =>
  new ErrorNegocio(
    HttpStatus.CONFLICT,
    `En ${lista(documentos)} ese pago por QR figura por Bs ${aImporte(monto)} y escribiste Bs ${aImporte(escrito)}. ` +
      'Revisa el comprobante; si el otro está mal, contabilidad lo corrige.',
    { code: 'QR_TOTAL_DISTINTO', field: 'qr_total', index, datos: datos(monto, asignado, documentos) },
  );
