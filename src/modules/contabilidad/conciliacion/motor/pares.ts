import { Calendario } from './fechas';
import { Coincidencia, Nombres } from './nombres';
import { Referencias, TipoReferencia } from './referencias';
import { ItemLibro, LineaBanco } from './tipos';

export interface Par {
  linea: LineaBanco;
  item: ItemLibro;
  referencia: TipoReferencia | null;
  conflicto: boolean;
  nombre: Coincidencia | null;
  habiles: number;
  dias: number;
  puntaje: number;
}

const POR_REFERENCIA = { EXACTA: 40, PARCIAL: 25, PARECIDA: 20 };
const POR_NOMBRE = { COMPLETO: 30, FUERTE: 22, APRENDIDO: 20, DEBIL: 8 };
/** Con más del mismo monto que esto, solo se miran los que además dicen algo. */
const MAX_POR_MONTO = 60;

export const bolivianos = (centimos: number) => {
  const [entero, decimales] = (Math.abs(centimos) / 100).toFixed(2).split('.');
  return `Bs ${entero.replace(/\B(?=(\d{3})+$)/g, '.')},${decimales}`;
};

const puntosPorFecha = (habiles: number, dias: number) =>
  dias === 0 ? 20 : habiles <= 1 ? 16 : habiles <= 3 ? 10 : Math.max(0, 9 - habiles);

/** Compara cada línea del banco con los movimientos del libro del mismo monto y fecha cercana. */
export class Pares {
  private readonly porMonto = new Map<number, ItemLibro[]>();
  private readonly porPersona = new Map<string, ItemLibro[]>();
  readonly deLinea = new Map<string, Par[]>();
  readonly deItem = new Map<string, Par[]>();

  constructor(
    private readonly calendario: Calendario,
    private readonly referencias: Referencias,
    private readonly nombres: Nombres,
    private readonly ventana: number,
    banco: LineaBanco[],
    libro: ItemLibro[],
  ) {
    const porFecha = [...libro].sort((a, b) => a.fecha.localeCompare(b.fecha));
    for (const item of porFecha) {
      this.sumar(this.porMonto, item.importe, item);
      for (const persona of item.personas) this.sumar(this.porPersona, persona, item);
    }
    const libres = new Set(libro.map(({ id }) => id));
    for (const linea of banco) {
      const candidatos = new Set([...this.delMismoMonto(linea), ...this.referencias.cercanos(linea)]);
      for (const persona of nombres.nombradas(linea.id))
        this.porPersona.get(persona)?.forEach((i) => candidatos.add(i));
      for (const item of candidatos) {
        if (item.importe !== linea.importe || !libres.has(item.id)) continue;
        const par = this.comparar(linea, item);
        if (!par) continue;
        this.sumar(this.deLinea, linea.id, par);
        this.sumar(this.deItem, item.id, par);
      }
    }
  }

  private sumar<K, V>(mapa: Map<K, V[]>, clave: K, valor: V): void {
    const lista = mapa.get(clave);
    if (lista) lista.push(valor);
    else mapa.set(clave, [valor]);
  }

  /** Movimientos del libro a nombre de estas personas dentro de la ventana de fechas. */
  dePersonas(personas: Iterable<string>, fecha: string): ItemLibro[] {
    const suyos = [...personas].flatMap((persona) => this.porPersona.get(persona) ?? []);
    return [...new Set(suyos)].filter((item) => this.calendario.dias(item.fecha, fecha) <= this.ventana);
  }

  private delMismoMonto(linea: LineaBanco): ItemLibro[] {
    const lista = this.porMonto.get(linea.importe) ?? [];
    const dia = this.calendario.numero(linea.fecha);
    let [bajo, alto] = [0, lista.length];
    while (bajo < alto) {
      const medio = (bajo + alto) >> 1;
      if (lista[medio].fecha < linea.fecha) bajo = medio + 1;
      else alto = medio;
    }
    const cercanos: ItemLibro[] = [];
    let [antes, despues] = [bajo - 1, bajo];
    const lejos = (i: number) =>
      i < 0 || i >= lista.length ? Infinity : Math.abs(this.calendario.numero(lista[i].fecha) - dia);
    while (cercanos.length < MAX_POR_MONTO) {
      const [a, b] = [lejos(antes), lejos(despues)];
      if (Math.min(a, b) > this.ventana) break;
      cercanos.push(a < b ? lista[antes--] : lista[despues++]);
    }
    return cercanos;
  }

  comparar(linea: LineaBanco, item: ItemLibro): Par | null {
    const dias = this.calendario.dias(linea.fecha, item.fecha);
    if (dias > this.ventana) return null;
    const habiles = this.calendario.habiles(linea.fecha, item.fecha);
    const { tipo, conflicto } = this.referencias.comparar(linea, item);
    const nombre = this.nombres.coincidencia(linea.id, item.personas);
    const puntaje =
      40 + puntosPorFecha(habiles, dias) + (tipo ? POR_REFERENCIA[tipo] : 0) + (nombre ? POR_NOMBRE[nombre.fuerza] : 0);
    return { linea, item, referencia: tipo, conflicto, nombre, habiles, dias, puntaje: Math.min(99, puntaje) };
  }

  /** El porqué, en palabras de quien concilia. */
  explicar(par: Par): string[] {
    return [
      `Mismo monto: ${bolivianos(par.linea.importe)}`,
      this.calendario.enPalabras(par.item.fecha, par.linea.fecha),
      ...explicarReferencia(par.referencia),
      ...explicarNombre(par.nombre),
      ...(par.conflicto ? ['La referencia del banco no es la que se escribió en CPA'] : []),
    ];
  }
}

function explicarReferencia(tipo: TipoReferencia | null): string[] {
  if (!tipo) return [];
  const textos = {
    EXACTA: 'La referencia es la misma',
    PARCIAL: 'La referencia termina igual',
    PARECIDA: 'La referencia difiere en una sola cifra',
  };
  return [textos[tipo]];
}

export function explicarNombre(nombre: Coincidencia | null): string[] {
  if (!nombre) return [];
  if (nombre.fuerza === 'APRENDIDO') {
    const veces = nombre.veces === 1 ? 'una vez' : `${nombre.veces} veces`;
    return [`Ese nombre ya pagó por este alumno ${veces}`];
  }
  if (!nombre.alias) return [];
  const quien = `«${`${nombre.alias.nombres} ${nombre.alias.apellidos}`.trim()}», ${nombre.alias.rol}`;
  return [
    nombre.fuerza === 'DEBIL' ? `El detalle solo coincide con un apellido de ${quien}` : `El detalle nombra a ${quien}`,
  ];
}
