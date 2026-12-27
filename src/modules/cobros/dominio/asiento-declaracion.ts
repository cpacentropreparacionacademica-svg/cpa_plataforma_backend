import { aCentavos, aImporte } from '../../agenda/dominio/dinero';

export type Concepto =
  | 'CAJA'
  | 'BANCO_QR'
  | 'PAQUETE'
  | 'SALDO_A_FAVOR'
  | 'SALDO_EN_DEUDA'
  | 'CXC_ALUMNO'
  | 'CXC_TUTOR'
  | 'DESCUENTO'
  | 'INGRESO'
  | 'INGRESO_CURSO'
  | 'SOBRANTE'
  | 'RECUPERACION'
  | 'OTRO_INGRESO'
  | 'SALDO_ANTERIOR';

/** Una línea del asiento antes de saber su cuenta. */
export interface LineaAsiento {
  concepto: Concepto;
  /** Titular de la subcuenta, en las de alumno y tutor. */
  titular: string | null;
  debe: string;
  haber: string;
}

export interface AlumnoDelAsiento {
  id: string;
  precio: string;
  efectivo: string;
  qr: string;
  valor_paquete: string;
  /** Lo que costaron esas horas al comprarlas: es lo que se libera del ingreso diferido. */
  costo_paquete: string;
  /** Dinero que el alumno ya tenía a favor: baja lo que el centro le debía. */
  saldo_a_favor: string;
  /** Parte de ese saldo que un asiento manual dejó en su cuenta por cobrar. */
  saldo_en_deuda: string;
  debe: string;
  /** Lo que pagó de más y se confirmó dejar a su favor: no es ingreso, el centro se lo debe. */
  queda_a_favor: string;
  descuento: string;
  /** Solo en la propuesta: con algo por autorizar no se confirma. */
  por_autorizar: string;
}

/**
 * El asiento de una declaración. Es una función pura y única: la usan la vista previa y la
 * confirmación, así el contador confirma exactamente lo que vio.
 *
 * El ingreso no es siempre el precio de la clase. Si el alumno paga con un paquete, el centro
 * gana lo que cobró por esas horas, no la tarifa del día: la rebaja por comprar un paquete ya
 * ocurrió al venderlo.
 *
 * Una matrícula no tiene tutor: su efectivo coincide o no se confirma, así que no hay faltante que cargarle.
 */
export function lineasDeDeclaracion(
  alumnos: AlumnoDelAsiento[],
  idTutor: string | null,
  efectivoRecibido: string,
  cuentaDeIngreso: 'INGRESO' | 'INGRESO_CURSO' = 'INGRESO',
): LineaAsiento[] {
  const suma = (campo: Exclude<keyof AlumnoDelAsiento, 'id'>) =>
    alumnos.reduce((total, alumno) => total + aCentavos(alumno[campo]), 0);
  const recibido = aCentavos(efectivoRecibido);
  const diferencia = recibido - suma('efectivo');
  const ingreso = suma('precio') - suma('valor_paquete') + suma('costo_paquete');

  const lineas: Array<[Concepto, string | null, number, number]> = [
    ['CAJA', null, recibido, 0],
    ['BANCO_QR', null, suma('qr'), 0],
    ...alumnos.map(({ id, costo_paquete }): [Concepto, string, number, number] => [
      'PAQUETE',
      id,
      aCentavos(costo_paquete),
      0,
    ]),
    ...alumnos.map(({ id, saldo_a_favor, saldo_en_deuda }): [Concepto, string, number, number] => [
      'SALDO_A_FAVOR',
      id,
      aCentavos(saldo_a_favor) - aCentavos(saldo_en_deuda),
      0,
    ]),
    // Antes que la deuda: el mayor gasta el saldo elegido con esta línea y no con la otra.
    ...alumnos.map(({ id, saldo_en_deuda }): [Concepto, string, number, number] => [
      'SALDO_EN_DEUDA',
      id,
      aCentavos(saldo_en_deuda),
      0,
    ]),
    ...alumnos.map(({ id, debe }): [Concepto, string, number, number] => ['CXC_ALUMNO', id, aCentavos(debe), 0]),
    ['CXC_TUTOR', idTutor, Math.max(-diferencia, 0), 0],
    ['DESCUENTO', null, suma('descuento') + suma('por_autorizar'), 0],
    [cuentaDeIngreso, null, 0, ingreso],
    ...alumnos.map(({ id, queda_a_favor }): [Concepto, string, number, number] => [
      'SALDO_A_FAVOR',
      id,
      0,
      aCentavos(queda_a_favor),
    ]),
    ['SOBRANTE', null, 0, Math.max(diferencia, 0)],
  ];
  return lineas
    .filter(([, , debe, haber]) => debe + haber > 0)
    .map(([concepto, titular, debe, haber]) => ({ concepto, titular, debe: aImporte(debe), haber: aImporte(haber) }));
}
