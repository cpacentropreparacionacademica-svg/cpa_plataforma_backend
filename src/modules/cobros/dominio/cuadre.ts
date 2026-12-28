import { HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { falta, regla } from '../../agenda/agenda.errores';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { normalizarReferencia } from '../../contabilidad/conciliacion/texto';
import type { AlumnoCierreDto } from '../../agenda/dto/dictado.dto';

/** Lo que se acordó con el alumno al agendar. Importes en centavos. */
export interface Condiciones {
  idEstudiante: string;
  precio: number;
  precioSiFalta: number;
  descuento: number;
  descuentoMotivo: string | null;
  descuentoPor: string | null;
  /** Parte del descuento que nadie autorizó todavía. */
  porAutorizar: number;
}

export interface LineaDeclarada {
  id_estudiante: string;
  falta: boolean;
  precio: string;
  efectivo: string;
  qr: string;
  referencia_qr: string | null;
  minutos_paquete: number;
  valor_paquete: string;
  saldo_a_favor: string;
  debe: string;
  queda_a_favor: string;
  descuento: string;
  descuento_motivo: string | null;
  descuento_por: string | null;
  por_autorizar: string;
}

/** Lo que cubren `minutos` de paquete, a precio de esta clase. Nunca más de lo que se debe. */
export function valorDeMinutos(precio: number, minutosClase: number, minutos: number, porCubrir: number): number {
  return Math.min(Math.round((precio * minutos) / minutosClase), porCubrir);
}

/**
 * Comprueba lo declarado por un alumno. Tiene que sumar exactamente lo que corresponde cobrar:
 * lo que falta no se convierte solo en deuda ni en descuento, porque nadie lo habría decidido. Lo
 * que sobra tampoco queda a favor si no se confirma: podría ser un error al escribir.
 */
export function cuadrarAlumno(
  declarado: AlumnoCierreDto,
  condiciones: Condiciones,
  minutosClase: number,
  index: number,
): LineaDeclarada {
  const { falta: falto } = declarado;
  const precio = falto ? condiciones.precioSiFalta : condiciones.precio;
  // El descuento es de la clase dictada: si faltó, paga el cargo por falta sin rebaja.
  const descuento = falto ? 0 : condiciones.descuento;
  const porAutorizar = falto ? 0 : condiciones.porAutorizar;
  const porCubrir = precio - descuento;
  const [efectivo, qr, debe] = [declarado.efectivo, declarado.qr, declarado.debe].map(aCentavos);
  const aFavor = aCentavos(declarado.saldo_a_favor);
  const minutos = declarado.minutos_paquete ?? 0;
  const referencia = referenciaDeQr(declarado.referencia_qr, qr, index);
  // Se descuenta el tiempo programado. Con un cargo del 50 %, la mitad; el minuto partido va entero.
  const tope = falto ? Math.ceil((minutosClase * precio) / Math.max(condiciones.precio, 1)) : minutosClase;
  if (minutos > (porCubrir > 0 ? tope : 0)) {
    throw noCuadra(`Son demasiados minutos de paquete: hay que cubrir Bs ${aImporte(porCubrir)}.`, index);
  }
  const queda = aCentavos(declarado.queda_a_favor);
  // Los minutos van enteros. Los que hacen falta para el resto valen el resto: el último no deja centavos de más.
  const resto = porCubrir - efectivo - qr - aFavor - debe;
  const justos = !queda && resto > 0 && minutos <= Math.ceil((tope * resto) / porCubrir);
  const paquete = valorDeMinutos(condiciones.precio, minutosClase, minutos, justos ? resto : porCubrir);
  const sobra = efectivo + qr + paquete + aFavor + debe - porCubrir;
  if (sobra < 0) {
    const faltan = aImporte(-sobra);
    throw noCuadra(
      `Faltan Bs ${faltan} para llegar a Bs ${aImporte(porCubrir)}. Si no los pagó, anótalos en «Debe».`,
      index,
      { faltan },
    );
  }
  exigirQuedaAFavor({ sobra, queda, corresponde: porCubrir, usaOtro: debe + aFavor > 0 }, (mensaje, campo, datos) =>
    regla('DECLARACION_NO_CUADRA', campo ?? 'alumnos', mensaje, index, datos),
  );
  return {
    id_estudiante: condiciones.idEstudiante,
    falta: falto,
    precio: aImporte(precio),
    efectivo: aImporte(efectivo),
    qr: aImporte(qr),
    referencia_qr: referencia,
    minutos_paquete: minutos,
    valor_paquete: aImporte(paquete),
    saldo_a_favor: aImporte(aFavor),
    debe: aImporte(debe),
    queda_a_favor: aImporte(queda),
    descuento: aImporte(descuento - porAutorizar),
    descuento_motivo: descuento ? condiciones.descuentoMotivo : null,
    descuento_por: descuento ? condiciones.descuentoPor : null,
    por_autorizar: aImporte(porAutorizar),
  };
}

/**
 * Lo que se paga de más queda a favor del alumno solo si quien cobra lo confirma, escribiendo cuánto.
 * Sin eso es el mismo rechazo de siempre, con la diferencia. En centavos.
 */
export function exigirQuedaAFavor(
  pago: { sobra: number; queda: number; corresponde: number; /** También debe algo o usa saldo. */ usaOtro: boolean },
  rechazo: (mensaje: string, campo: 'queda_a_favor' | null, datos: { sobran: string }) => Error,
): void {
  const { sobra, queda, corresponde, usaOtro } = pago;
  const datos = { sobran: aImporte(sobra) };
  if (queda === 0 && sobra === 0) return;
  if (queda === 0) {
    const mensaje = `Sobran Bs ${datos.sobran}: corresponde cobrar Bs ${aImporte(corresponde)}. Si los pagó de más, confirma que quedan a su favor.`;
    throw rechazo(mensaje, null, datos);
  }
  if (queda !== sobra) {
    throw rechazo(
      `Pusiste Bs ${aImporte(queda)} a favor y sobran Bs ${datos.sobran}. Revisa lo cobrado.`,
      'queda_a_favor',
      datos,
    );
  }
  if (usaOtro) {
    throw rechazo(
      'Si pagó de más, no puede quedar debiendo ni usar su saldo en el mismo cobro.',
      'queda_a_favor',
      datos,
    );
  }
}

const noCuadra = (mensaje: string, index: number, datos?: Record<string, string>): ErrorNegocio =>
  regla('DECLARACION_NO_CUADRA', 'alumnos', mensaje, index, datos);

/** El comprobante de lo que se pagó por QR, o nada si no hubo. Sin letras ni números, o solo con ceros, no identifica ningún pago. */
export function referenciaDeQr(escrita: string | null | undefined, qr: number, index?: number): string | null {
  if (qr <= 0) return null;
  const referencia = escrita?.trim();
  if (!referencia) throw falta('referencia_qr', 'Escribe el número de comprobante del QR.', index);
  if (/[\p{L}1-9]/u.test(referencia)) return referencia;
  const mensaje = 'El comprobante del QR debe tener letras o números. Cópialo como sale en el pago.';
  throw new ErrorNegocio(HttpStatus.BAD_REQUEST, mensaje, { code: 'DATO_INVALIDO', field: 'referencia_qr', index });
}

/** La llave de un pago por QR: la misma forma con que se busca en el banco. */
export const llaveDelPago = (referencia: string): string =>
  normalizarReferencia(referencia) || referencia.toUpperCase().replace(/[^\p{L}\p{N}]/gu, '') || referencia.trim();
