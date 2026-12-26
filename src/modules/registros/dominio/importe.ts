import { HttpStatus } from '@nestjs/common';
import { Cuerpo } from './cuerpo';

/** Lo más que se registra en un documento: evita que un cero de más pase como dinero. */
const MAXIMO = 999_999_999_99;

/** `'12.5'` → `1250`. El texto ya viene revisado, con dos decimales como mucho. */
export function centavos(texto: unknown): number {
  const [entero, decimal = ''] = String(texto ?? '0').split('.');
  return Number(entero) * 100 + Number(decimal.padEnd(2, '0').slice(0, 2)) * (entero.startsWith('-') ? -1 : 1);
}

export const aTexto = (valor: number): string => (valor / 100).toFixed(2);
export const bs = (valor: number): string => `Bs ${aTexto(valor).replace('.', ',')}`;

/** Un importe del formulario en centavos. Vacío vale cero. */
export function importe(cuerpo: Cuerpo, campo: string): number {
  const valor = centavos(cuerpo.decimal(campo) ?? '0');
  if (valor <= MAXIMO) return valor;
  throw cuerpo.error(campo, 'El importe es demasiado grande. Revísalo.', 'DATO_INVALIDO', HttpStatus.BAD_REQUEST);
}

export function importeObligatorio(cuerpo: Cuerpo, campo: string, mensaje: string, positivo = true): number {
  cuerpo.decimalObligatorio(campo, mensaje, { positivo });
  return importe(cuerpo, campo);
}

export interface PagoDeCompra {
  efectivo: number;
  banco: number;
  porPagar: number;
}

/** Cómo se pagó una compra. Las partes deben sumar el total: nada se supone. */
export function repartirPago(cuerpo: Cuerpo, total: number): PagoDeCompra {
  const pago = {
    efectivo: importe(cuerpo, 'efectivo'),
    banco: importe(cuerpo, 'banco'),
    porPagar: importe(cuerpo, 'por_pagar'),
  };
  const diferencia = total - pago.efectivo - pago.banco - pago.porPagar;
  if (diferencia === 0) return pago;
  throw cuerpo.error(
    'efectivo',
    diferencia > 0
      ? `Falta decir cómo se pagaron ${bs(diferencia)}, o anótalos como pendientes.`
      : `Lo pagado y lo pendiente suman ${bs(-diferencia)} más de lo que costó.`,
    'PAGO_NO_CUADRA',
    HttpStatus.UNPROCESSABLE_ENTITY,
  );
}

export interface PorPagar {
  id: string;
  saldo: number;
}

/** Reparte un pago entre lo pendiente, en el orden recibido. */
export function repartirEntre(pendientes: PorPagar[], pagado: number): Array<{ id: string; importe: number }> {
  let resta = pagado;
  return pendientes.flatMap(({ id, saldo }) => {
    const parte = Math.min(resta, saldo);
    resta -= parte;
    return parte > 0 ? [{ id, importe: parte }] : [];
  });
}
