/** Dinero en centavos enteros: ninguna cuenta pasa por decimales binarios. */
export function aCentavos(importe: string | number | null | undefined): number {
  const [enteros, decimales = ''] = String(importe ?? '0').split('.');
  return Number(enteros) * 100 + Number(decimales.padEnd(2, '0').slice(0, 2));
}

export const aImporte = (centavos: number): string =>
  `${Math.floor(centavos / 100)}.${String(centavos % 100).padStart(2, '0')}`;

/** Precio de `minutos` a tanto la hora, al centavo. */
export const porTiempo = (precioHora: string, minutos: number): number =>
  Math.round((aCentavos(precioHora) * minutos) / 60);

/** `porcentaje` admite dos decimales. */
export const porcentajeDe = (centavos: number, porcentaje: number): number =>
  Math.round((centavos * Math.round(porcentaje * 100)) / 10000);
