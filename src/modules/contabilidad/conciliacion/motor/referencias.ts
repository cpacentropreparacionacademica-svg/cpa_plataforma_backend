import { casiIguales, normalizarReferencia } from '../texto';
import { Calendario } from './fechas';
import { Entrada, ItemLibro, LineaBanco } from './tipos';

export type TipoReferencia = 'EXACTA' | 'PARCIAL' | 'PARECIDA';
const cifras = (ref: string) => ref.replace(/\D/g, '').length;
/** Con menos cifras, dos referencias iguales pueden ser casualidad. */
const FIABLE = 6;
/** Una referencia que se repite tanto es del banco (un número de cuenta), no de un pago. */
const MAX_REPETIDA = 12;

/** Las referencias de una línea: su columna y los números largos escritos en el detalle. */
export function referenciasDe(linea: LineaBanco): string[] {
  const propia = normalizarReferencia(linea.referencia);
  const escritas = (linea.detalle ?? '').toUpperCase().match(/[A-Z0-9][A-Z0-9-]{4,}/g) ?? [];
  const todas = [
    cifras(propia) >= 4 ? propia : '',
    ...escritas.map(normalizarReferencia).filter((r) => cifras(r) >= 5),
  ];
  return [...new Set(todas.filter(Boolean))];
}

export interface Grupo {
  banco: LineaBanco[];
  libro: ItemLibro[];
  referencias: string[];
  /** Cada referencia suma lo mismo en el banco y en CPA. */
  cuadra: boolean;
  fiable: boolean;
}

export class Referencias {
  private readonly delBanco = new Map<string, string[]>();
  private readonly delLibro = new Map<string, string[]>();
  private readonly enBanco = new Map<string, LineaBanco[]>();
  private readonly enLibro = new Map<string, ItemLibro[]>();
  private readonly cercanas = new Map<string, Set<string>>();

  constructor(private readonly entrada: Entrada) {
    for (const linea of entrada.banco) this.anotar(this.delBanco, this.enBanco, linea, referenciasDe(linea));
    for (const item of entrada.libro) {
      const suyas = item.respaldos.map((r) => normalizarReferencia(r.referencia)).filter((r) => cifras(r) >= 4);
      this.anotar(this.delLibro, this.enLibro, item, [...new Set(suyas)]);
    }
    for (const [ref, lineas] of this.enBanco) if (lineas.length > MAX_REPETIDA) this.enBanco.delete(ref);
    for (const ref of this.enLibro.keys()) {
      for (const pista of pistas(ref)) this.cercanas.set(pista, (this.cercanas.get(pista) ?? new Set()).add(ref));
    }
  }

  private anotar<T extends { id: string }>(
    porId: Map<string, string[]>,
    indice: Map<string, T[]>,
    item: T,
    refs: string[],
  ) {
    porId.set(item.id, refs);
    for (const ref of refs) indice.set(ref, [...(indice.get(ref) ?? []), item]);
  }

  /** Movimientos del banco y del libro unidos por la misma referencia, aunque sean varios de cada lado. */
  grupos(): Grupo[] {
    const vistas = new Set<string>();
    const grupos: Grupo[] = [];
    for (const inicio of this.enLibro.keys()) {
      if (vistas.has(inicio) || !this.enBanco.has(inicio)) continue;
      const cola = [inicio];
      const referencias: string[] = [];
      const banco = new Map<string, LineaBanco>();
      const libro = new Map<string, ItemLibro>();
      for (let ref = cola.pop(); ref !== undefined; ref = cola.pop()) {
        if (vistas.has(ref)) continue;
        vistas.add(ref);
        referencias.push(ref);
        for (const linea of this.enBanco.get(ref) ?? []) {
          banco.set(linea.id, linea);
          cola.push(...(this.delBanco.get(linea.id) ?? []).filter((r) => this.enLibro.has(r)));
        }
        for (const item of this.enLibro.get(ref) ?? []) {
          libro.set(item.id, item);
          cola.push(...(this.delLibro.get(item.id) ?? []));
        }
      }
      const grupo = { banco: [...banco.values()], libro: [...libro.values()], referencias };
      grupos.push({ ...grupo, cuadra: this.cuadra(grupo), fiable: referencias.every((ref) => cifras(ref) >= FIABLE) });
    }
    return grupos;
  }

  private cuadra({ banco, libro, referencias }: Pick<Grupo, 'banco' | 'libro' | 'referencias'>): boolean {
    const suma = (lista: Array<{ importe: number }>) => lista.reduce((total, { importe }) => total + importe, 0);
    const signos = new Set([...banco, ...libro].map(({ importe }) => Math.sign(importe)));
    if (signos.size !== 1 || suma(banco) !== suma(libro)) return false;
    return referencias.every((ref) => {
      const respaldos = libro.flatMap((item) =>
        item.respaldos.filter((r) => normalizarReferencia(r.referencia) === ref),
      );
      if (respaldos.some((r) => r.importe === null)) return true;
      const declarado = respaldos.reduce((total, r) => total + (r.importe as number), 0);
      return Math.abs(suma(this.enBanco.get(ref) ?? [])) === declarado;
    });
  }

  yaUsadas = (item: ItemLibro) => (this.delLibro.get(item.id) ?? []).filter((ref) => this.entrada.usadas.has(ref));
  tieneReferencia = (item: ItemLibro) => (this.delLibro.get(item.id) ?? []).length > 0;

  /** Del libro, los que tienen una referencia igual o parecida a la de esta línea. */
  cercanos(linea: LineaBanco): ItemLibro[] {
    const encontradas = new Set(
      (this.delBanco.get(linea.id) ?? []).flatMap((ref) =>
        pistas(ref).flatMap((p) => [...(this.cercanas.get(p) ?? [])]),
      ),
    );
    return [...encontradas].flatMap((ref) => this.enLibro.get(ref) ?? []);
  }

  comparar(linea: LineaBanco, item: ItemLibro): { tipo: TipoReferencia | null; conflicto: boolean } {
    const [suyas, propias] = [this.delLibro.get(item.id) ?? [], this.delBanco.get(linea.id) ?? []];
    if (!suyas.length || !propias.length) return { tipo: null, conflicto: false };
    let tipo: TipoReferencia | null = null;
    for (const a of propias) {
      for (const b of suyas) {
        if (a === b) return { tipo: 'EXACTA', conflicto: false };
        const [corta, larga] = a.length < b.length ? [a, b] : [b, a];
        if (cifras(corta) >= 5 && larga.endsWith(corta)) tipo = 'PARCIAL';
        else if (!tipo && corta.length >= 7 && casiIguales(a, b)) tipo = 'PARECIDA';
      }
    }
    return { tipo, conflicto: tipo === null };
  }
}

/** Claves con que se encuentran dos referencias que terminan igual o difieren en una cifra. */
function pistas(ref: string): string[] {
  const claves = ref.length >= 5 ? [`fin:${ref.slice(-5)}`] : [];
  if (ref.length >= 7 && ref.length <= 24) {
    claves.push(ref, ...Array.from(ref, (_, i) => ref.slice(0, i) + ref.slice(i + 1)));
  }
  return claves;
}

export const fechasCercanas = (grupo: Grupo, calendario: Calendario, maximo: number): boolean =>
  grupo.banco.every((b) => grupo.libro.every((l) => calendario.dias(b.fecha, l.fecha) <= maximo));
