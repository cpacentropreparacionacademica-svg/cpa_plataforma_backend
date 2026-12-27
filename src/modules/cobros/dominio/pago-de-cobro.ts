import { regla } from '../../agenda/agenda.errores';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { referenciaDeQr } from './cuadre';

export interface PagoEscrito {
  efectivo?: string;
  qr?: string;
  referencia_qr?: string | null;
  saldo_a_favor?: string;
  debe?: string;
  queda_a_favor?: string;
}

/** Lo que hay que pagar, en centavos. */
export interface PorPagar {
  total: number;
  /** De lo anterior, lo que puede quedar debiendo: paquetes, productos y cargos. */
  fiable: number;
  anticipos: number;
  tieneAlumno: boolean;
}

/** Cómo quedó pagado, en centavos. `efectivo` es lo que se queda en la caja: sin el vuelto. */
export interface Pago {
  efectivo: number;
  vuelto: number;
  qr: number;
  referencia: string | null;
  aFavor: number;
  debe: number;
  queda: number;
  faltan: number;
}

const noCuadra = (mensaje: string, campo: string, datos?: Record<string, string>) =>
  regla('PAGO_NO_CUADRA', campo, mensaje, undefined, datos);

/**
 * Efectivo + QR + saldo a favor + lo que queda debiendo = total. Los billetes de más son vuelto; lo que
 * sobra de otra manera solo queda a favor si se confirma cuánto. Con `parcial` lo que falta se informa.
 */
export function cuadrarPago(escrito: PagoEscrito, porPagar: PorPagar, parcial = false): Pago {
  const { total, fiable, anticipos, tieneAlumno } = porPagar;
  const [entregado, qr, aFavor] = [escrito.efectivo, escrito.qr, escrito.saldo_a_favor].map(aCentavos);
  const [debe, queda] = [escrito.debe, escrito.queda_a_favor].map(aCentavos);
  if (!tieneAlumno && aFavor + debe + queda > 0) {
    const campo = aFavor ? 'saldo_a_favor' : debe ? 'debe' : 'queda_a_favor';
    throw regla('REGLA_NO_CUMPLIDA', campo, 'Elige al alumno: sin alumno solo se cobra en efectivo o por QR.');
  }
  if (debe > fiable) {
    const mensaje = fiable
      ? `De este cobro solo puede quedar debiendo hasta Bs ${aImporte(fiable)}: lo demás se paga ahora.`
      : 'Aquí no hay nada que pueda quedar debiendo: un anticipo se paga ahora y una deuda ya la debe.';
    throw regla('REGLA_NO_CUMPLIDA', 'debe', mensaje);
  }
  if (aFavor > total - anticipos) {
    const mensaje = anticipos
      ? 'Un anticipo es dinero nuevo: no se paga con el saldo a favor.'
      : `Hay que cobrar Bs ${aImporte(total)}: no hace falta usar tanto saldo a favor.`;
    throw regla('REGLA_NO_CUMPLIDA', 'saldo_a_favor', mensaje);
  }
  if (queda && aFavor + debe) {
    throw noCuadra('Si pagó de más, no puede quedar debiendo ni usar su saldo en el mismo cobro.', 'queda_a_favor');
  }
  // En una vista previa el comprobante todavía puede faltar.
  const referencia = parcial && !escrito.referencia_qr?.trim() ? null : referenciaDeQr(escrito.referencia_qr, qr);
  const sobra = entregado + qr + aFavor + debe - total;
  if (sobra < 0) {
    const faltan = aImporte(-sobra);
    if (!parcial) throw noCuadra(`Faltan Bs ${faltan} para llegar a Bs ${aImporte(total)}.`, 'efectivo', { faltan });
    return { efectivo: entregado, vuelto: 0, qr, referencia, aFavor, debe, queda: 0, faltan: -sobra };
  }
  if (queda > sobra) {
    const mensaje = `Pusiste Bs ${aImporte(queda)} a favor y sobran Bs ${aImporte(sobra)}. Revisa lo cobrado.`;
    throw noCuadra(mensaje, 'queda_a_favor', { sobran: aImporte(sobra) });
  }
  const vuelto = sobra - queda;
  if (vuelto > entregado) {
    const sobran = aImporte(vuelto - entregado);
    throw noCuadra(
      `Sobran Bs ${sobran} que no son billetes: no hay vuelto que dar. Si pagó de más, confirma que quedan a su favor.`,
      debe ? 'debe' : 'qr',
      { sobran },
    );
  }
  if (vuelto && debe) {
    const sobran = aImporte(vuelto);
    throw noCuadra(`No se da vuelto si queda debiendo: sobran Bs ${sobran}. Baja lo que queda debiendo.`, 'debe', {
      sobran,
    });
  }
  return { efectivo: entregado - vuelto, vuelto, qr, referencia, aFavor, debe, queda, faltan: 0 };
}

/** Lo que ya debía sigue debiéndose antes que lo que se lleva hoy. */
const ORDEN_DEL_DEBE = ['ANTERIOR', 'OTRO', 'PAQUETE', 'PRODUCTO'];

/** Qué parte de lo que queda debiendo lleva cada renglón. Lo que no puede quedar debiendo no lleva nada. */
export function repartirDebe(
  renglones: Array<{ tipo: string; clase?: string; importe: number }>,
  debe: number,
): Array<number | undefined> {
  const partes: Array<number | undefined> = renglones.map(() => undefined);
  let resto = debe;
  for (const cual of ORDEN_DEL_DEBE) {
    renglones.forEach(({ tipo, clase, importe }, i) => {
      if ((clase ?? tipo) !== cual) return;
      const parte = Math.min(importe, resto);
      partes[i] = parte;
      resto -= parte;
    });
  }
  return partes;
}

/** Cantidad con tres decimales por un precio en centavos, al centavo. */
export const importeDe = (cantidad: string, precio: number): number => {
  const [enteros, decimales = ''] = cantidad.split('.');
  return Math.round(((Number(enteros) * 1000 + Number(decimales.padEnd(3, '0'))) * precio) / 1000);
};
