import { createHash } from 'crypto';
import { invalido } from '../../gestion/gestion.comun';
import { leerEntero } from '../conciliacion.comun';
import { limpiar, normalizar } from '../texto';
import { Matriz } from './celdas';
import { Columnas, Formato, PAPELES, Reconocido } from './formato';
import { FilaConError, Lectura } from './lectura';
import { Comparado } from './repetidos';

/** Formato que la persona corrigió en pantalla. Se valida como cualquier otro dato que llega. */
export function leerFormato(valor: unknown, filas: Matriz): Formato {
  const ancho = filas[0]?.length ?? 0;
  const datos = (valor && typeof valor === 'object' ? valor : {}) as Record<string, unknown>;
  const fila = leerEntero(datos.fila_titulos ?? -1, 'fila_titulos', -1, Math.min(filas.length, 200) - 1);
  const crudas = (datos.columnas && typeof datos.columnas === 'object' ? datos.columnas : {}) as Record<
    string,
    unknown
  >;
  const columna = (v: unknown, campo: string) => leerEntero(v, campo, 0, ancho - 1);
  const detalle = Array.isArray(crudas.detalle) ? crudas.detalle.slice(0, 4).map((c) => columna(c, 'detalle')) : [];
  const columnas: Columnas = { detalle: [...new Set(detalle)] };
  for (const papel of PAPELES) {
    if (crudas[papel] !== undefined && crudas[papel] !== null) columnas[papel] = columna(crudas[papel], papel);
  }
  if (columnas.fecha === undefined) throw invalido('fecha', 'Indica qué columna es la fecha.', 'DATO_OBLIGATORIO');
  const conDos = columnas.abono !== undefined && columnas.cargo !== undefined;
  if (columnas.importe === undefined && !conDos) {
    throw invalido('importe', 'Indica las columnas de abono y cargo, o la del importe con signo.', 'DATO_OBLIGATORIO');
  }
  if (columnas.importe !== undefined) {
    delete columnas.abono;
    delete columnas.cargo;
  } else delete columnas.tipo;
  const usadas = PAPELES.flatMap((papel) => columnas[papel] ?? []);
  if (new Set(usadas).size !== usadas.length) throw invalido('columnas', 'Una columna no puede servir para dos cosas.');
  if (!['.', ','].includes(String(datos.decimal)))
    throw invalido('decimal', 'Indica si los decimales van con punto o con coma.');
  if (!['DMA', 'MDA'].includes(String(datos.orden_fecha)))
    throw invalido('orden_fecha', 'Indica si la fecha empieza por el día o por el mes.');
  return {
    fila_titulos: fila,
    titulos: fila < 0 ? [] : filas[fila].map((celda) => limpiar(normalizar(celda.texto), 60)),
    columnas,
    decimal: datos.decimal as Formato['decimal'],
    orden_fecha: datos.orden_fecha as Formato['orden_fecha'],
  };
}

/** Lo que la persona vio y aceptó. Si algo cambia antes de guardar, no se guarda. */
export function huellaDePrevia(archivo: string, formato: Formato, filas: Comparado[], errores: FilaConError[]): string {
  // En un orden fijo: el mismo formato puede volver de la pantalla o de la base con sus datos en otro.
  const { fila_titulos, columnas, decimal, orden_fecha } = formato;
  const elegido = [
    fila_titulos,
    columnas.detalle,
    PAPELES.map((papel) => columnas[papel] ?? null),
    decimal,
    orden_fecha,
  ];
  const resumen = [archivo, elegido, filas.map((f) => [f.fila, f.estado]), errores.map((e) => e.fila)];
  return createHash('sha256').update(JSON.stringify(resumen)).digest('hex');
}

/** Títulos y tres ejemplos por columna, para que la persona confirme de un vistazo. */
export function muestraDeColumnas(filas: Matriz, formato: Formato) {
  const datos = filas.slice(formato.fila_titulos + 1);
  return (filas[0] ?? []).map((_, columna) => ({
    columna,
    titulo: formato.fila_titulos < 0 ? null : limpiar(filas[formato.fila_titulos][columna].texto, 60) || null,
    ejemplos: datos
      .map((fila) => limpiar(fila[columna].texto, 60))
      .filter(Boolean)
      .slice(0, 3),
  }));
}

const DUDAS: Record<Reconocido['dudas'][number], string> = {
  FECHA: 'No se encontró la columna de la fecha: elígela.',
  IMPORTES: 'Revisa las columnas de abono y cargo: el saldo no las confirma.',
  DECIMAL: 'No está claro si los decimales van con punto o con coma: revisa los importes.',
  ORDEN_FECHA: 'Ninguna fecha pasa del día 12: confirma que empieza por el día.',
  REFERENCIA:
    'Revisa qué columna trae el número de documento o de operación: hay más de una posible, o solo un número de fila.',
  SIN_SALDO: 'El extracto no trae saldo: no se puede comprobar si falta algún movimiento.',
};
export const explicarDudas = (dudas: Reconocido['dudas']) =>
  dudas.map((codigo) => ({ codigo, mensaje: DUDAS[codigo] }));

export function contarEstados(filas: Comparado[], lectura: Lectura) {
  const contar = (estado: string) => filas.filter((fila) => fila.estado === estado).length;
  return {
    nuevas: contar('NUEVO'),
    repetidas: contar('REPETIDO'),
    dudosas: contar('DUDOSO'),
    con_error: lectura.errores.length,
    omitidas: lectura.omitidas,
  };
}
