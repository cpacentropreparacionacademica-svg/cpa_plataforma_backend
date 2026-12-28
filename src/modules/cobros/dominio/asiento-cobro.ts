import { aImporte } from '../../agenda/dominio/dinero';
import type { Concepto, LineaAsiento } from './asiento-declaracion';

/** Un cobro de ventanilla en centavos, sin sus productos: esos llevan sus propias cuentas. */
export interface CobroPorAsentar {
  alumno: string | null;
  /** Lo que llegó de verdad. */
  recibido: number;
  efectivo: number;
  qr: number;
  aFavor: number;
  /** Parte de ese saldo que un asiento manual dejó en su cuenta por cobrar. */
  enDeuda: number;
  queda: number;
  rebajas: number;
  renglones: Array<{
    tipo: string;
    clase?: string | null;
    importe: number;
    /** Lo que queda debiendo. */ debe?: number;
  }>;
}

/**
 * El asiento de un cobro, en una sola lista. Es una función pura: la usan la vista previa y el check, así
 * el contador aprueba exactamente lo que vio. El orden importa: el saldo a favor se gasta antes de dejar
 * otro, y cada anticipo y cada renglón que queda debiendo es su propia partida (`v_deuda_de_cobro` los une
 * por ese orden). Una deuda anterior no es ingreso: sale de la cuenta general, que no tiene alumno.
 */
export function lineasDeCobro(cobro: CobroPorAsentar): LineaAsiento[] {
  const { alumno, renglones } = cobro;
  const de = (...tipos: string[]) => renglones.filter(({ tipo }) => tipos.includes(tipo));
  const suma = (filas: Array<{ importe: number }>) => filas.reduce((total, { importe }) => total + importe, 0);
  const paquetes = de('PAQUETE');
  const cargos = (cual: string) => renglones.filter(({ clase }) => clase === cual);
  const lineas: Array<[Concepto, string | null, number, number]> = [
    ['CAJA', null, cobro.recibido, 0],
    ['BANCO_QR', null, cobro.qr, 0],
    ['SALDO_A_FAVOR', alumno, cobro.aFavor - cobro.enDeuda, 0],
    ['SALDO_EN_DEUDA', alumno, cobro.enDeuda, 0],
    ...renglones.map(({ debe = 0 }): [Concepto, string | null, number, number] => ['CXC_ALUMNO', alumno, debe, 0]),
    ['DESCUENTO', null, cobro.rebajas, 0],
    ['CXC_ALUMNO', alumno, 0, suma(de('DEUDA')) + cobro.rebajas],
    ...de('CLASE', 'POR_CONFIRMAR', 'ANTICIPO').map(({ importe }): [Concepto, string | null, number, number] => [
      'SALDO_A_FAVOR',
      alumno,
      0,
      importe,
    ]),
    ['SALDO_A_FAVOR', alumno, 0, cobro.queda],
    ['PAQUETE', alumno, 0, suma(paquetes)],
    ['OTRO_INGRESO', null, 0, suma(cargos('OTRO'))],
    ['SALDO_ANTERIOR', null, 0, suma(cargos('ANTERIOR'))],
    ['RECUPERACION', null, 0, suma(de('CASTIGADA'))],
    ['SOBRANTE', null, 0, cobro.recibido - cobro.efectivo],
  ];
  return lineas
    .filter(([, , debe, haber]) => debe + haber > 0)
    .map(([concepto, titular, debe, haber]) => ({ concepto, titular, debe: aImporte(debe), haber: aImporte(haber) }));
}
