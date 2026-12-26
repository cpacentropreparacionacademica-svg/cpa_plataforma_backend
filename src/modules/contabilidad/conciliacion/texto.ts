/** Texto comparable: sin tildes, mayúsculas ni signos. La ñ se conserva: Peña y Pena son personas distintas. */
export function normalizar(valor: unknown): string {
  return String(valor ?? '')
    .toLowerCase()
    .replace(/ñ/g, '\ue000')
    .normalize('NFD')
    .replace(/n\u0303/g, '\ue000')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\ue000/g, 'ñ')
    .replace(/[^a-z0-9ñ]+/g, ' ')
    .trim();
}

/** Para buscar: «munoz» encuentra «MUÑOZ». Solo mira los valores, no los nombres de los datos. */
export const paraBuscar = (valor: unknown): string =>
  valor && typeof valor === 'object'
    ? Object.values(valor).map(paraBuscar).join(' ')
    : normalizar(valor).replace(/ñ/g, 'n');

export const palabras = (valor: unknown): string[] => normalizar(valor).split(' ').filter(Boolean);

/** Una referencia se compara sin espacios, guiones ni ceros a la izquierda: `000-123 45` es `12345`. */
export function normalizarReferencia(valor: unknown): string {
  return String(valor ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/^0+/, '');
}

/** ¿Difieren en una sola letra: cambiada, de más, de menos o intercambiada con la siguiente? */
export function casiIguales(a: string, b: string): boolean {
  if (a === b) return true;
  const [corta, larga] = a.length <= b.length ? [a, b] : [b, a];
  if (larga.length - corta.length > 1) return false;
  let i = 0;
  while (i < corta.length && corta[i] === larga[i]) i += 1;
  if (corta.length !== larga.length) return corta.slice(i) === larga.slice(i + 1);
  if (corta.slice(i + 1) === larga.slice(i + 1)) return true;
  return corta[i] === larga[i + 1] && corta[i + 1] === larga[i] && corta.slice(i + 2) === larga.slice(i + 2);
}

/** Quita lo invisible y lo que sobra de un texto que viene de fuera. */
export function limpiar(valor: unknown, maximo: number): string {
  return String(valor ?? '')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maximo)
    .trim();
}
