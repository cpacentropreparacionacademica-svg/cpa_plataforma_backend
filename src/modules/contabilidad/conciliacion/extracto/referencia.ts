import { Matriz } from './celdas';

/** «Nro.» a secas puede ser el número de fila; «Nro. Doc.» o «Comprobante», no. */
const SIN_NOMBRE = /^(nro|numero|num|secuencia|codigo|cod)$/;
const CASI_IGUAL = 0.9;

/** Sube o baja de uno en uno con números cortos: cuenta las filas, no identifica pagos. */
export function esNumeroDeFila(textos: string[]): boolean {
  const numeros = textos.filter(Boolean).map((texto) => (/^\d{1,5}\.?$/.test(texto) ? parseInt(texto, 10) : NaN));
  if (numeros.length < 2) return numeros.length === 1 && textos.length === 1 && numeros[0] === 1;
  const seguidos = numeros.slice(1).filter((n, i) => Math.abs(n - numeros[i]) === 1).length;
  return seguidos / (numeros.length - 1) >= 0.8;
}

/** Entre las columnas que se llaman como una referencia, la que de verdad identifica cada pago va primero. */
export function elegirReferencia(
  datos: Matriz,
  titulos: string[],
  candidatas: number[],
): { posibles: number[]; duda: boolean } {
  const columnas = candidatas
    .map((columna) => {
      const textos = datos.map((fila) => fila[columna].texto.trim());
      const distintos = new Set(textos.filter(Boolean)).size;
      return { columna, distintos, deFila: esNumeroDeFila(textos), conNombre: !SIN_NOMBRE.test(titulos[columna]) };
    })
    .filter(({ distintos }) => distintos > 0);
  // Un «Comprobante» que va de uno en uno puede ser del banco; un «Nro.» así solo cuenta las filas.
  const buenas = columnas
    .filter(({ deFila, conNombre }) => conNombre || !deFila)
    .sort((a, b) => Number(a.deFila) - Number(b.deFila) || b.distintos - a.distintos);
  if (!buenas.length) return { posibles: [], duda: columnas.length > 0 };
  const parejas = buenas.filter(
    ({ distintos, deFila }) => deFila === buenas[0].deFila && distintos >= buenas[0].distintos * CASI_IGUAL,
  );
  const elegida = parejas.find(({ conNombre }) => conNombre) ?? parejas[0];
  const rivales = parejas.filter((otra) => otra !== elegida && otra.conNombre === elegida.conNombre);
  return { posibles: [elegida.columna], duda: rivales.length > 0 };
}
