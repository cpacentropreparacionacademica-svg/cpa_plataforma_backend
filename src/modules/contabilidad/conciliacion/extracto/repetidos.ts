import { createHash } from 'crypto';
import { normalizar, normalizarReferencia } from '../texto';
import { Movimiento } from './lectura';

export interface Guardado {
  id: string;
  fecha: string;
  importe: number;
  huella: string;
  ocurrencia: number;
  saldo: number | null;
}
export type Estado = 'NUEVO' | 'REPETIDO' | 'DUDOSO';
export interface Comparado extends Movimiento {
  huella: string;
  estado: Estado;
  motivo: string | null;
}

export function huellaDeMovimiento(m: Pick<Movimiento, 'fecha' | 'importe' | 'referencia' | 'detalle'>): string {
  const partes = [m.fecha, m.importe, normalizarReferencia(m.referencia), normalizar(m.detalle)];
  return createHash('sha256').update(partes.join('|')).digest('hex');
}

const agrupar = <T>(lista: T[], clave: (item: T) => string): Map<string, T[]> => {
  const grupos = new Map<string, T[]>();
  for (const item of lista) {
    const grupo = grupos.get(clave(item));
    if (grupo) grupo.push(item);
    else grupos.set(clave(item), [item]);
  }
  return grupos;
};

/**
 * Compara el archivo con lo ya guardado de esas fechas.
 *
 * Se cuentan apariciones, no se buscan coincidencias: si el archivo trae dos pagos iguales y hay uno
 * guardado, el segundo es nuevo. El saldo, cuando lo hay, dice cuál es cuál. Lo que podría ser el
 * mismo movimiento escrito de otra manera no se guarda ni se descarta solo: lo decide una persona.
 */
export function compararConGuardados(movimientos: Movimiento[], guardados: Guardado[]) {
  const filas: Comparado[] = movimientos.map((m) => ({
    ...m,
    huella: huellaDeMovimiento(m),
    estado: 'NUEVO',
    motivo: null,
  }));
  const libres = new Set(guardados);
  const pendientes = new Set(filas);
  type Alguno = Comparado | Guardado;
  // La clave es exacta, así que diez mil filas iguales no cuestan más que diez mil distintas.
  const emparejar = (
    clave: (x: Alguno) => string,
    filasQue: (f: Comparado) => boolean,
    guardadosQue: (g: Guardado) => boolean,
  ) => {
    const porClave = agrupar([...libres].filter(guardadosQue).reverse(), clave);
    for (const fila of [...pendientes].filter(filasQue)) {
      const igual = porClave.get(clave(fila))?.pop();
      if (!igual) continue;
      libres.delete(igual);
      pendientes.delete(fila);
      Object.assign(fila, { estado: 'REPETIDO', motivo: 'Ya estaba guardado de un extracto anterior.' });
    }
  };
  const parecido = (x: Alguno) => `${x.fecha}|${x.importe}`;
  const conSaldo = (x: Alguno) => x.saldo !== null;
  const sinSaldo = (x: Alguno) => x.saldo === null;
  emparejar((x) => `${x.huella}|${x.saldo}`, conSaldo, conSaldo);
  emparejar((x) => x.huella, conSaldo, sinSaldo);
  emparejar(
    (x) => x.huella,
    sinSaldo,
    () => true,
  );
  emparejar((x) => `${parecido(x)}|${x.saldo}`, conSaldo, conSaldo);

  const sobran = agrupar([...libres], parecido);
  for (const fila of pendientes) {
    const otros = sobran.get(parecido(fila));
    if (!otros?.length) continue;
    otros.pop();
    fila.estado = 'DUDOSO';
    fila.motivo = 'Hay un movimiento guardado del mismo día y monto con otro detalle o saldo. ¿Es el mismo?';
  }
  // Sin saldo, un archivo que no trae todo lo guardado de ese día puede ser la otra mitad del día.
  const incompletos = new Set([...libres].map(({ fecha }) => fecha));
  for (const fila of filas) {
    if (fila.estado !== 'REPETIDO' || fila.saldo !== null || !incompletos.has(fila.fecha)) continue;
    fila.estado = 'DUDOSO';
    fila.motivo = 'Hay uno igual guardado, pero este archivo no trae todo lo de ese día. ¿Es el mismo?';
  }
  return { filas, faltan: [...libres] };
}

/** Número de cada movimiento nuevo entre los que son idénticos a él. */
export function numerarOcurrencias(nuevos: Comparado[], guardados: Guardado[]): number[] {
  const ultima = new Map<string, number>();
  for (const g of guardados) ultima.set(g.huella, Math.max(ultima.get(g.huella) ?? 0, g.ocurrencia));
  return nuevos.map(({ huella }) => {
    const n = (ultima.get(huella) ?? 0) + 1;
    ultima.set(huella, n);
    return n;
  });
}
