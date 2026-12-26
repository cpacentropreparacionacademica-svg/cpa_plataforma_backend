import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { falta, regla } from '../../agenda/agenda.errores';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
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
 * lo que falta no se convierte solo en deuda ni en descuento, porque nadie lo habría decidido.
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
  const referencia = declarado.referencia_qr?.trim() || null;

  if (qr > 0 && !referencia) throw falta('referencia_qr', 'Escribe el número de comprobante del QR.', index);
  // Se descuenta el tiempo programado. Con un cargo del 50 %, la mitad; el minuto partido va entero.
  const tope = falto ? Math.ceil((minutosClase * precio) / Math.max(condiciones.precio, 1)) : minutosClase;
  if (minutos > (porCubrir > 0 ? tope : 0)) {
    throw noCuadra(`Son demasiados minutos de paquete: hay que cubrir Bs ${aImporte(porCubrir)}.`, index);
  }
  const paquete = valorDeMinutos(condiciones.precio, minutosClase, minutos, porCubrir);
  const diferencia = porCubrir - (efectivo + qr + paquete + aFavor + debe);
  if (diferencia !== 0) {
    const cuanto = aImporte(Math.abs(diferencia));
    throw noCuadra(
      diferencia > 0
        ? `Faltan Bs ${cuanto} para llegar a Bs ${aImporte(porCubrir)}. Si no los pagó, anótalos en «Debe».`
        : `Sobran Bs ${cuanto}: corresponde cobrar Bs ${aImporte(porCubrir)}.`,
      index,
    );
  }
  return {
    id_estudiante: condiciones.idEstudiante,
    falta: falto,
    precio: aImporte(precio),
    efectivo: aImporte(efectivo),
    qr: aImporte(qr),
    referencia_qr: qr > 0 ? referencia : null,
    minutos_paquete: minutos,
    valor_paquete: aImporte(paquete),
    saldo_a_favor: aImporte(aFavor),
    debe: aImporte(debe),
    descuento: aImporte(descuento - porAutorizar),
    descuento_motivo: descuento ? condiciones.descuentoMotivo : null,
    descuento_por: descuento ? condiciones.descuentoPor : null,
    por_autorizar: aImporte(porAutorizar),
  };
}

const noCuadra = (mensaje: string, index: number): ErrorNegocio =>
  regla('DECLARACION_NO_CUADRA', 'alumnos', mensaje, index);

/** La misma referencia escrita con espacios, guiones o minúsculas es el mismo pago. */
export const normalizarReferencia = (referencia: string): string =>
  referencia.toUpperCase().replace(/[^\p{L}\p{N}]/gu, '') || referencia.trim();
