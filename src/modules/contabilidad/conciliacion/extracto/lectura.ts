import { hoyLaPaz } from '../../../../common/utils/fecha-negocio.util';
import { limpiar, normalizar } from '../texto';
import { Matriz } from './celdas';
import { esResumen, Formato, importeDe, papelDe, PAPELES } from './formato';
import { leerFecha, leerImporte, partesDeFecha } from './valores';

export interface Movimiento {
  /** Número de fila en el archivo, como lo muestra Excel. */
  fila: number;
  fecha: string;
  importe: number;
  referencia: string | null;
  detalle: string | null;
  saldo: number | null;
}
export interface FilaConError {
  fila: number;
  error: string;
  texto: string;
}
export interface Salto {
  fila: number;
  esperado: number;
  encontrado: number;
}
export interface Lectura {
  /** Del más antiguo al más reciente, aunque el archivo venga al revés. */
  movimientos: Movimiento[];
  errores: FilaConError[];
  /** Encabezados repetidos, totales y filas sin movimiento. */
  omitidas: number;
  desde: string | null;
  hasta: string | null;
  saldo_inicial: number | null;
  saldo_final: number | null;
  /** Filas donde el saldo no sigue al anterior: puede faltar un movimiento. */
  saltos: Salto[];
}

const ES_TOTAL = /\b(total(es)?|subtotal|suma|sumas|saldo (inicial|final|anterior|actual|al)|transporte|van|vienen)\b/;

/** Convierte las filas del archivo en movimientos. Lo que no se entiende se informa; nunca se adivina. */
export function interpretar(filas: Matriz, formato: Formato, hoy = hoyLaPaz()): Lectura {
  const { columnas, decimal, orden_fecha: orden } = formato;
  const movimientos: Movimiento[] = [];
  const errores: FilaConError[] = [];
  const cargosPorSigno: Record<string, FilaConError[]> = { '1': [], '-1': [] };
  let omitidas = 0;
  let anterior: number | null = null;
  const usadas = [...PAPELES.flatMap((papel) => columnas[papel] ?? []), ...columnas.detalle];
  const columnaFecha = columnas.fecha ?? 0;

  filas.slice(formato.fila_titulos + 1).forEach((celdas, i) => {
    const fila = formato.fila_titulos + i + 2;
    const texto = limpiar(
      celdas
        .map((celda) => celda.texto)
        .filter(Boolean)
        .join(' · '),
      160,
    );
    if (!texto) return;
    const fallar = (error: string) => errores.push({ fila, error, texto });
    const fecha = leerFecha(celdas[columnaFecha], orden);
    const importe = importeDe(celdas, columnas, decimal);
    const saldo = columnas.saldo === undefined ? null : leerImporte(celdas[columnas.saldo], decimal);
    const palabras = normalizar(texto);
    const esTitulo = celdas.filter((celda) => papelDe(normalizar(celda.texto))).length >= 3 && !fecha;

    if (esResumen(celdas) || (!importe && importe !== undefined && ES_TOTAL.test(palabras))) {
      // «Saldo anterior» antes del primer movimiento es el saldo de partida.
      if (saldo != null && !movimientos.length && /saldo (inicial|anterior)/.test(palabras)) anterior = saldo;
      omitidas += 1;
      return;
    }
    if (esTitulo || (!fecha && (importe === null || ES_TOTAL.test(palabras)))) {
      omitidas += 1;
      return;
    }
    if (!fecha) {
      const escrita = celdas[columnaFecha].texto;
      if (!escrita && importe === undefined) return void (omitidas += 1);
      const alReves = partesDeFecha(escrita) && leerFecha(celdas[columnaFecha], orden === 'DMA' ? 'MDA' : 'DMA');
      return void fallar(
        !escrita
          ? 'Tiene importe pero no fecha.'
          : alReves
            ? `La fecha «${limpiar(escrita, 30)}» no existe con el orden ${orden === 'DMA' ? 'día/mes' : 'mes/día'}.`
            : `«${limpiar(escrita, 30)}» no es una fecha.`,
      );
    }
    if (usadas.some((c) => celdas[c].formula)) {
      return void fallar('Tiene una fórmula. El extracto del banco no trae fórmulas: descárgalo otra vez.');
    }
    if (importe === undefined) return void fallar('No se entiende el importe, o tiene abono y cargo a la vez.');
    if (!importe) return void (omitidas += 1);
    if (saldo === undefined) return void fallar('No se entiende el saldo.');
    if (fecha > hoy) return void fallar(`La fecha ${fecha} todavía no llegó.`);
    if (fecha < '2000-01-01') return void fallar(`La fecha ${fecha} no parece correcta.`);
    if (columnas.cargo !== undefined && importe < 0) {
      const signo = Math.sign(leerImporte(celdas[columnas.cargo], decimal) ?? 0);
      cargosPorSigno[String(signo)]?.push({ fila, texto, error: 'Este cargo tiene el signo al revés que los demás.' });
    }
    const referencia = columnas.referencia === undefined ? '' : limpiar(celdas[columnas.referencia].texto, 80);
    const detalle = limpiar(
      columnas.detalle
        .map((c) => celdas[c].texto)
        .filter(Boolean)
        .join(' · '),
      300,
    );
    movimientos.push({ fila, fecha, importe, referencia: referencia || null, detalle: detalle || null, saldo });
  });

  // Un cargo en negativo entre cargos positivos puede ser una devolución: lo decide una persona.
  const [positivos, negativos] = [cargosPorSigno['1'], cargosPorSigno['-1']];
  const raros =
    positivos.length && negativos.length ? (positivos.length < negativos.length ? positivos : negativos) : [];
  const apartar = new Set(raros.map(({ fila }) => fila));
  errores.push(...raros);
  const validos = enOrden(movimientos.filter(({ fila }) => !apartar.has(fila)));

  const primero = validos[0];
  const ultimo = validos[validos.length - 1];
  const rango = rangoEscrito(filas.slice(0, Math.max(0, formato.fila_titulos)), orden);
  const cubre = rango && primero && rango.desde <= primero.fecha && rango.hasta >= ultimo.fecha && rango.hasta <= hoy;
  const conSaldo = columnas.saldo !== undefined && primero?.saldo != null;
  return {
    movimientos: validos,
    errores: errores.sort((a, b) => a.fila - b.fila),
    omitidas,
    desde: (cubre ? rango.desde : primero?.fecha) ?? null,
    hasta: (cubre ? rango.hasta : ultimo?.fecha) ?? null,
    saldo_inicial: conSaldo ? (primero.saldo as number) - primero.importe : anterior,
    saldo_final: ultimo?.saldo ?? null,
    saltos: buscarSaltos(validos),
  };
}

/** Posiciones donde el saldo no es el anterior más el importe. */
const saltosDe = (lista: Movimiento[]): number[] =>
  lista.flatMap((m, i) => {
    const previo = lista[i - 1]?.saldo ?? null;
    return previo !== null && m.saldo !== null && previo + m.importe !== m.saldo ? [i] : [];
  });

/** El banco lista lo último primero o al final. Dentro de un solo día lo aclara el saldo. */
function enOrden(lista: Movimiento[]): Movimiento[] {
  if (lista.length < 2) return lista;
  let suben = 0;
  for (let i = 1; i < lista.length; i += 1) {
    suben += Math.sign(lista[i].fecha.localeCompare(lista[i - 1].fecha));
  }
  const alReves = [...lista].reverse();
  const invertir = suben < 0 || (suben === 0 && saltosDe(alReves).length < saltosDe(lista).length);
  // El orden dentro del día es el del banco: `sort` es estable y no lo toca.
  return (invertir ? alReves : lista).sort((a, b) => a.fecha.localeCompare(b.fecha));
}

const buscarSaltos = (lista: Movimiento[]): Salto[] =>
  saltosDe(lista).map((i) => ({
    fila: lista[i].fila,
    esperado: (lista[i - 1].saldo as number) + lista[i].importe,
    encontrado: lista[i].saldo as number,
  }));

/** «Del 01/06/2026 al 30/06/2026», escrito encima de la tabla. */
function rangoEscrito(portada: Matriz, orden: Formato['orden_fecha']): { desde: string; hasta: string } | null {
  for (const fila of portada) {
    const texto = fila.map((celda) => celda.texto).join(' ');
    if (!/\b(del?|desde|periodo|hasta|al)\b/i.test(texto.normalize('NFD').replace(/[\u0300-\u036f]/g, ''))) continue;
    const fechas = (texto.match(/\d{1,4}[/.-]\d{1,2}[/.-]\d{2,4}/g) ?? [])
      .map((escrita) => leerFecha({ texto: escrita }, orden))
      .filter((fecha): fecha is string => Boolean(fecha));
    if (fechas.length === 2 && fechas[0] <= fechas[1]) return { desde: fechas[0], hasta: fechas[1] };
  }
  return null;
}
