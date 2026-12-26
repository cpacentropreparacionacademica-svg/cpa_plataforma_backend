import { redondear } from '../../../common/utils/accounting.util';

const MESES = { MENSUAL: 1, BIMESTRAL: 2, TRIMESTRAL: 3, SEMESTRAL: 6, ANUAL: 12 } as const;
export type Frecuencia = keyof typeof MESES;
export const FRECUENCIAS = Object.keys(MESES) as Frecuencia[];

export interface DeudaPactada {
  monto_inicial: number;
  saldo: number;
  /** Porcentaje anual: 12.5 es 12,5 %. */
  tasa_anual: number;
  tipo_tasa: string;
  capitalizacion: string | null;
  plazo_meses: number;
  tipo_calculo_cuotas: string;
  frecuencia_cuotas: string;
  tipo_pago: string;
  tipo_primer_pago: string;
  anualidad_acordada: number | null;
  seguro_desgravamen_fijo: number | null;
  seguro_desgravamen_variable: number | null;
  cuotas_pagadas: number;
}

export interface Cuota {
  capital: number;
  interes: number;
  seguro: number;
  total: number;
}

/**
 * La próxima cuota según lo pactado, para proponerla: quien paga la corrige con lo que diga el banco.
 * Sin propuesta (`null`) si ya no se debe nada o si se pactó algo que aquí no se puede calcular con certeza.
 */
export function proximaCuota(deuda: DeudaPactada): Cuota | null {
  const { saldo, monto_inicial: monto } = deuda;
  const pactoComun = deuda.tipo_pago === 'VENCIDAS' && deuda.tipo_primer_pago === 'INMEDIATA';
  if (saldo <= 0 || !pactoComun || deuda.seguro_desgravamen_variable) return null;

  const meses = MESES[deuda.frecuencia_cuotas as Frecuencia] ?? 1;
  const cuotas = Math.max(1, Math.ceil(deuda.plazo_meses / meses));
  const faltan = cuotas - deuda.cuotas_pagadas;
  const tasa = tasaDelPeriodo(deuda, meses);
  const interes = redondear(saldo * tasa);
  const capital = faltan <= 1 ? saldo : Math.min(saldo, redondear(capitalDe(deuda, { monto, cuotas, tasa, interes })));
  const seguro = redondear(deuda.seguro_desgravamen_fijo ?? 0);
  if (capital < 0) return null;
  return { capital, interes, seguro, total: redondear(capital + interes + seguro) };
}

function capitalDe(
  deuda: DeudaPactada,
  { monto, cuotas, tasa, interes }: { monto: number; cuotas: number; tasa: number; interes: number },
): number {
  if (deuda.tipo_calculo_cuotas === 'AMERICANO') return 0;
  if (deuda.tipo_calculo_cuotas === 'ALEMAN') return monto / cuotas;
  const fija = deuda.anualidad_acordada ?? (tasa ? (monto * tasa) / (1 - (1 + tasa) ** -cuotas) : monto / cuotas);
  return fija - interes;
}

function tasaDelPeriodo(deuda: DeudaPactada, meses: number): number {
  const anual = deuda.tasa_anual / 100;
  if (deuda.tipo_tasa !== 'COMPUESTA') return (anual * meses) / 12;
  const veces = 12 / (MESES[deuda.capitalizacion as Frecuencia] ?? 1);
  return (1 + anual / veces) ** ((veces * meses) / 12) - 1;
}
