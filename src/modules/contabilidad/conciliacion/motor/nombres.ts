import { casiIguales, palabras } from '../texto';
import { Alias, LineaBanco, ReglaPagador } from './tipos';

/** COMPLETO: nombre y dos apellidos. FUERTE: nombre y apellido. DEBIL: solo coincide un apellido. */
export type Fuerza = 'COMPLETO' | 'FUERTE' | 'APRENDIDO' | 'DEBIL';
export interface Coincidencia {
  fuerza: Fuerza;
  alias: Alias | null;
  veces?: number;
}

const PARTICULAS = new Set(['de', 'del', 'la', 'las', 'los', 'el', 'y', 'e', 'san', 'santa', 'van', 'von', 'da', 'di']);
const DEL_BANCO = new Set(
  (
    'abono abonos ach app banca banco bco bs bob boliviano bolivianos caja cargo cargos clase clases cobro codigo com concepto cpa credito cta ctas ' +
    'cuenta cuentas debito deposito depositos des desde destino efectivo electronica electronico enviado envio fecha glosa interbancaria ' +
    'interbancario internet mediante mensualidad movil movimiento nota nro num numero online operacion orden origen otro otros pago pagos para ' +
    'por qr recibido recibida ref referencia retiro simple sucursal ter terceros tercero trans transf transferencia tr trn tx ventanilla web ' +
    'apoyo escolar materia matematica matematicas algebra calculo fisica quimica biologia ingles lenguaje literatura examen ' +
    'enero febrero marzo abril mayo junio julio agosto septiembre setiembre octubre noviembre diciembre'
  ).split(' '),
);
const esPalabra = (palabra: string) => /^[a-zñ]{2,}$/.test(palabra);
const deNombre = (valor: string) => palabras(valor).filter((p) => esPalabra(p) && !PARTICULAS.has(p));

/** Palabras del extracto que podrían ser de un nombre: sin cifras, meses ni jerga del banco. */
export const palabrasDeNombre = (linea: Pick<LineaBanco, 'referencia' | 'detalle'>): string[] =>
  palabras(`${linea.detalle ?? ''} ${linea.referencia ?? ''}`).filter(
    (p) => esPalabra(p) && p.length > 2 && !DEL_BANCO.has(p) && !PARTICULAS.has(p),
  );

/** Concepto de un cargo sin lo que cambia cada mes: «Comisión mant. cta 001 junio» → «comision mant». */
export const patronDeConcepto = (detalle: string | null): string =>
  palabras(detalle)
    .filter(
      (p) =>
        esPalabra(p) && (!DEL_BANCO.has(p) || ['transferencia', 'cargo', 'retiro'].includes(p)) && !PARTICULAS.has(p),
    )
    .slice(0, 8)
    .join(' ');

export const cumplePatron = (patron: string, presentes: ReadonlySet<string>) =>
  patron.split(' ').every((palabra) => presentes.has(palabra));

interface AliasListo {
  alias: Alias;
  nombres: string[];
  apellidos: string[];
}

interface Escrito {
  /** Palabras conocidas que aparecen, corregidas si traían un error. */
  conocidas: Set<string>;
  corregidas: Set<string>;
  /** Tal como vienen y en su orden. */
  enOrden: string[];
}

/** Letras quitadas de a una: dos palabras con un error entre ellas comparten alguna variante. */
const variantes = (palabra: string) => [
  palabra,
  ...Array.from(palabra, (_, i) => palabra.slice(0, i) + palabra.slice(i + 1)),
];

/** Quién aparece en cada línea del banco. Tolera tildes, orden distinto y una letra mal en palabras largas. */
export class Nombres {
  private readonly porPersona = new Map<string, AliasListo[]>();
  private readonly porPalabra = new Map<string, Set<AliasListo>>();
  private readonly parecidas = new Map<string, Set<string>>();
  private readonly palabrasDe = new Map<string, Escrito>();
  private readonly aprendidas = new Map<string, Map<string, number>>();
  private readonly fuertes = new Map<string, Set<string>>();
  private readonly directas = new Map<string, Set<string>>();
  /** Palabras que trae buena parte del extracto: son del formato del banco, no de quien paga. */
  private readonly delFormato = new Set<string>();

  constructor(alias: Alias[], pagadores: ReglaPagador[], lineas: LineaBanco[]) {
    for (const uno of alias) {
      const listo = { alias: uno, nombres: deNombre(uno.nombres), apellidos: deNombre(uno.apellidos) };
      if (uno.rol === 'proveedor') listo.apellidos = listo.nombres;
      // Nombre completo en un solo campo: los apellidos van al final.
      else if (!listo.apellidos.length && listo.nombres.length > 1) {
        listo.apellidos = listo.nombres.splice(listo.nombres.length > 2 ? -2 : -1);
      }
      this.porPersona.set(uno.id, [...(this.porPersona.get(uno.id) ?? []), listo]);
      for (const palabra of [...listo.nombres, ...listo.apellidos]) {
        const quienes = this.porPalabra.get(palabra) ?? new Set();
        this.porPalabra.set(palabra, quienes.add(listo));
      }
    }
    for (const palabra of this.porPalabra.keys()) {
      if (palabra.length < 5) continue;
      for (const v of variantes(palabra)) this.parecidas.set(v, (this.parecidas.get(v) ?? new Set()).add(palabra));
    }
    const reglasPor = new Map<string, ReglaPagador[]>();
    for (const regla of pagadores) {
      const primera = regla.patron.split(' ')[0];
      reglasPor.set(primera, [...(reglasPor.get(primera) ?? []), regla]);
    }
    for (const linea of lineas) this.leer(linea, reglasPor);
    const veces = new Map<string, number>();
    for (const { enOrden } of this.palabrasDe.values())
      for (const palabra of new Set(enOrden)) veces.set(palabra, (veces.get(palabra) ?? 0) + 1);
    for (const [palabra, n] of veces) if (n >= 4 && n > lineas.length * 0.25) this.delFormato.add(palabra);
  }

  private leer(linea: LineaBanco, reglasPor: Map<string, ReglaPagador[]>): void {
    const escritas = new Set(palabrasDeNombre(linea));
    const conocidas = new Set<string>();
    const corregidas = new Set<string>();
    for (const palabra of escritas) {
      for (const conocida of this.reconocer(palabra)) {
        conocidas.add(conocida);
        if (conocida !== palabra) corregidas.add(conocida);
      }
    }
    for (const palabra of escritas) corregidas.delete(palabra);
    const escrito = { conocidas, corregidas, enOrden: palabrasDeNombre(linea) };
    this.palabrasDe.set(linea.id, escrito);
    const personas = new Set<string>();
    // Hacen falta dos palabras: quien solo comparte la más común (Flores, Rojas) no hace falta mirarlo.
    const quienes = [...conocidas].map((palabra) => this.porPalabra.get(palabra) as Set<AliasListo>);
    const masComun = quienes.reduce((a, b) => (b.size > a.size ? b : a), new Set<AliasListo>());
    const candidatos = new Set(quienes.filter((grupo) => grupo !== masComun).flatMap((grupo) => [...grupo]));
    for (const listo of candidatos) {
      const fuerza = this.comparar(listo, escrito);
      if (fuerza && fuerza !== 'DEBIL') personas.add(listo.alias.id);
    }
    const reglas = new Map<string, number>();
    // Una regla editada a mano puede usar cualquier palabra del detalle.
    const todas = new Set(palabras(linea.detalle));
    for (const palabra of todas) {
      for (const regla of reglasPor.get(palabra) ?? []) {
        if (cumplePatron(regla.patron, todas)) reglas.set(regla.id_persona, regla.veces);
      }
    }
    this.aprendidas.set(linea.id, reglas);
    this.directas.set(linea.id, new Set(personas));
    for (const id of reglas.keys()) personas.add(id);
    this.fuertes.set(linea.id, personas);
  }

  private reconocer(palabra: string): string[] {
    if (this.porPalabra.has(palabra)) return [palabra];
    if (palabra.length < 5) return [];
    const cercanas = new Set(variantes(palabra).flatMap((v) => [...(this.parecidas.get(v) ?? [])]));
    return [...cercanas].filter((conocida) => casiIguales(palabra, conocida));
  }

  private comparar({ alias, nombres, apellidos }: AliasListo, escrito: Escrito): Fuerza | null {
    const hay = (lista: string[]) => lista.filter((p, i) => escrito.conocidas.has(p) && lista.indexOf(p) === i);
    const suyos = hay(nombres);
    const familia = hay(apellidos);
    if (alias.rol === 'proveedor') return suyos.length >= 2 ? 'FUERTE' : null;
    if (!suyos.length || !familia.length) return familia.length ? 'DEBIL' : null;
    const exactas = [...suyos, ...familia].every((palabra) => !escrito.corregidas.has(palabra));
    // Mario y María Pérez Gómez son hermanos, y María José no es María: solo vale el nombre tal cual.
    const esEl = exactas && suyos.includes(nombres[0]) && familia.length >= 2;
    return esEl && !this.traeOtroNombre(escrito.enOrden, [...nombres, ...apellidos]) ? 'COMPLETO' : 'FUERTE';
  }

  /** ¿Hay una palabra ajena pegada al nombre? */
  private traeOtroNombre(enOrden: string[], propias: string[]): boolean {
    const esPropia = (palabra?: string) => palabra !== undefined && propias.includes(palabra);
    return enOrden.some((palabra, i) => !esPropia(palabra) && (esPropia(enOrden[i - 1]) || esPropia(enOrden[i + 1])));
  }

  /** Personas a las que la línea nombra con claridad, o por quienes ya pagó ese mismo nombre. */
  nombradas(idLinea: string): ReadonlySet<string> {
    return this.fuertes.get(idLinea) ?? new Set();
  }

  /** Como `nombradas`, sin contar lo aprendido una sola vez: pudo ser un error del que confirmó. */
  confirmadas(idLinea: string): ReadonlySet<string> {
    const repetidas = [...(this.aprendidas.get(idLinea) ?? [])].filter(([, veces]) => veces > 1).map(([id]) => id);
    return new Set([...(this.directas.get(idLinea) ?? []), ...repetidas]);
  }

  /** ¿Trae el nombre de alguien que no comparte ni una palabra con estas personas ni con su familia? */
  nombraAOtro(idLinea: string, personas: string[]): boolean {
    const escrito = this.palabrasDe.get(idLinea);
    const suyas = personas.flatMap((id) => this.porPersona.get(id) ?? []);
    if (!escrito || !suyas.length) return false;
    if (escrito.enOrden.filter((palabra) => !this.delFormato.has(palabra)).length < 2) return false;
    return !suyas.some(({ nombres, apellidos }) => [...nombres, ...apellidos].some((p) => escrito.conocidas.has(p)));
  }

  /** ¿La línea no dice de quién es? */
  esAnonima = (idLinea: string): boolean => !this.palabrasDe.get(idLinea)?.enOrden.length;

  /** La mejor coincidencia entre lo que dice la línea y cualquiera de estas personas. */
  coincidencia(idLinea: string, personas: string[]): Coincidencia | null {
    const presentes = this.palabrasDe.get(idLinea);
    const reglas = this.aprendidas.get(idLinea);
    let mejor: Coincidencia | null = null;
    const orden: Fuerza[] = ['DEBIL', 'APRENDIDO', 'FUERTE', 'COMPLETO'];
    const proponer = (nueva: Coincidencia) => {
      if (!mejor || orden.indexOf(nueva.fuerza) > orden.indexOf(mejor.fuerza)) mejor = nueva;
    };
    for (const id of personas) {
      const veces = reglas?.get(id);
      if (veces) proponer({ fuerza: 'APRENDIDO', alias: null, veces });
      if (!presentes?.conocidas.size) continue;
      for (const listo of this.porPersona.get(id) ?? []) {
        const fuerza = this.comparar(listo, presentes);
        if (fuerza) proponer({ fuerza, alias: listo.alias });
      }
    }
    return mejor;
  }
}
