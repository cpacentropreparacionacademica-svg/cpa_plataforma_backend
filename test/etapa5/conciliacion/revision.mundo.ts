import {
  Alias,
  Entrada,
  ItemLibro,
  LineaBanco,
  Propuesta,
  ReglaPagador,
} from '../../../src/modules/contabilidad/conciliacion/motor/tipos';

/**
 * Segundo generador de extractos, escrito al revisar sin mirar el primero: las reglas no deben acertar
 * solo con los casos de quien las hizo. Precios que se repiten, números correlativos y errores de copia.
 */
export type Azar = () => number;
export function azar(semilla: number): Azar {
  let a = semilla >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const uno = <T>(r: Azar, lista: readonly T[]): T => lista[Math.floor(r() * lista.length)];
const entre = (r: Azar, a: number, b: number) => a + Math.floor(r() * (b - a + 1));

const NOMBRES =
  'Juan María José Luis Carla Ana Diego Lucía Mateo Camila Daniel Valeria Jorge Paola Kevin Brenda Álvaro Noelia Ximena Iván'.split(
    ' ',
  );
const APELLIDOS =
  'Mamani Quispe Flores Condori Rojas Vargas Choque Peña Núñez Gutiérrez Suárez Justiniano Áñez Roca Cuéllar Méndez Salvatierra Montaño'.split(
    ' ',
  );
const PRECIOS = [4000, 4000, 4000, 6000, 8000, 8000, 10500, 12000, 16000, 50000];
export const CUENTA_PROPIA = '4010887766';

interface Persona {
  id: string;
  nombres: string;
  apellidos: string;
  padre: { nombres: string; apellidos: string; registrado: boolean } | null;
}
export interface Real extends LineaBanco {
  saldo: number;
}
export interface Mundo {
  banco: Real[];
  libro: ItemLibro[];
  alias: Alias[];
  pagadores: ReglaPagador[];
  /** De cada movimiento del libro, la línea del banco que de verdad lo pagó. */
  verdad: Map<string, string>;
  /** Copiaron el número de otro pago y nada en el extracto lo delata: ni el nombre ni otra línea. */
  copiados: Set<string>;
}

const dia = (n: number) => new Date(Date.UTC(2026, 5, n)).toISOString().slice(0, 10);
const plano = (texto: string) => texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/** Cómo numera cada banco: correlativo, por fecha, letras y cifras, o seis cifras que vuelven a empezar. */
export type Numeracion = 'CORRELATIVO' | 'POR_FECHA' | 'LETRAS' | 'DIARIO' | 'CUENTA';
function numerador(tipo: Numeracion, r: Azar) {
  let n = entre(r, 7_300_000, 7_900_000);
  let ultimo = 0;
  let delDia = 0;
  return (d: number) => {
    n += entre(r, 1, 4);
    if (d !== ultimo) [ultimo, delDia] = [d, 100_000];
    delDia += entre(r, 1, 9);
    if (tipo === 'POR_FECHA') return `${dia(d).replace(/-/g, '')}${String(delDia).slice(-5)}`;
    if (tipo === 'LETRAS') return `QR${n.toString(16).toUpperCase()}${entre(r, 100, 999)}`;
    if (tipo === 'DIARIO') return String(delDia);
    return String(n).padStart(10, '0');
  };
}

function cambiarCifra(ref: string, r: Azar): string {
  const i = ref.length - 1 - entre(r, 0, 2);
  if (r() < 0.4) return ref.slice(0, i - 1) + ref[i] + ref[i - 1] + ref.slice(i + 1);
  return ref.slice(0, i) + String((Number(ref[i]) || 0) + 1).slice(-1) + ref.slice(i + 1);
}

function crearPersonas(r: Azar, cuantas: number): Persona[] {
  const personas: Persona[] = [];
  for (let i = 0; i < cuantas; i += 1) {
    const apellidos = `${uno(r, APELLIDOS)} ${uno(r, APELLIDOS)}`;
    const [paterno, materno] = apellidos.split(' ');
    const deMadre = r() < 0.4;
    const suyos = `${deMadre ? materno : paterno} ${uno(r, APELLIDOS)}`;
    const padre = r() < 0.7 ? { nombres: uno(r, NOMBRES), apellidos: suyos, registrado: r() < 0.5 } : null;
    const nombres = r() < 0.4 ? `${uno(r, NOMBRES)} ${uno(r, NOMBRES)}` : uno(r, NOMBRES);
    personas.push({ id: String(1000 + i), nombres, apellidos, padre });
    // Un hermano: mismos apellidos y mismo padre.
    if (r() < 0.2) personas.push({ id: String(5000 + i), nombres: uno(r, NOMBRES), apellidos, padre });
  }
  return personas;
}

function detalleDe(r: Azar, quien: { nombres: string; apellidos: string }, nombrado: number): string {
  if (r() > nombrado) return uno(r, ['ABONO QR', 'PAGO QR SIMPLE', 'TRANSF. INTERBANCARIA', 'DEPOSITO CTA 10025']);
  const [n, a] = [plano(quien.nombres).toUpperCase(), plano(quien.apellidos).toUpperCase()];
  const texto = uno(r, [`TRANSF DE ${a} ${n}`, `ABONO QR ${n} ${a}`, `QR ${n.split(' ')[0]} ${a}`, `ACH ${a} ${n[0]}`]);
  return r() < 0.3 ? texto.slice(0, 24) : texto;
}

export function crearMundo(semilla: number, numeracion: Numeracion): Mundo {
  const r = azar(semilla);
  const nombrado = uno(r, [0, 0.6, 0.95]);
  const personas = crearPersonas(r, entre(r, 15, 45));
  const numerar = numerador(numeracion, r);
  const [banco, libro]: [Real[], ItemLibro[]] = [[], []];
  const verdad = new Map<string, string>();
  const verdadera = new Map<string, string>();
  const entro = (d: number, importe: number, detalle: string, referencia: string) => {
    const id = `${banco.length + 1}`;
    const columna = numeracion === 'CUENTA' ? CUENTA_PROPIA : referencia;
    const texto = numeracion === 'CUENTA' ? `${detalle} ${referencia}` : detalle;
    banco.push({ id, fecha: dia(d), importe, referencia: columna, detalle: texto, saldo: 0 });
    verdadera.set(id, referencia);
    return id;
  };
  const cobro = (d: number, importe: number, quien: Persona, referencia: string | null, respalda = importe) => {
    const id = `L${libro.length + 1}`;
    const respaldos = referencia ? [{ referencia, importe: r() < 0.8 ? respalda : null }] : [];
    const comun = { clase: 'ASIENTO' as const, id_documento: id, numero: null, glosa: null, qr: true, revierte: null };
    libro.push({ ...comun, id, fecha: dia(d), importe, respaldos, personas: [quien.id] });
    return id;
  };
  let previa = numerar(1);
  for (let d = 1; d <= 28; d += 1) {
    for (let k = entre(r, 1, 7); k > 0; k -= 1) {
      const quien = uno(r, personas);
      const paga = quien.padre && r() < 0.6 ? quien.padre : quien;
      const importe = uno(r, PRECIOS);
      const ref = numerar(d);
      const detalle = detalleDe(r, paga, nombrado);
      const escrita = () => {
        const x = r();
        if (x < 0.68) return ref;
        if (x < 0.76) return ref.slice(-entre(r, 4, 6));
        if (x < 0.84) return cambiarCifra(ref, r);
        if (x < 0.88) return previa;
        if (x < 0.91) return CUENTA_PROPIA;
        if (x < 0.93) return dia(d).split('-').reverse().join('');
        return null;
      };
      const suerte = r();
      const llega = Math.min(28, d + uno(r, [0, 0, 0, 1, 2]));
      if (suerte < 0.1) entro(d, importe, detalle, ref);
      else if (suerte < 0.18) {
        // Nunca llegó. Algunas veces la captura era de otro pago.
        cobro(d, importe, quien, r() < 0.4 ? uno(r, [previa, cambiarCifra(ref, r)]) : ref);
      } else if (suerte < 0.23) {
        // Un depósito para dos hermanos o dos clases.
        const linea = entro(llega, importe * 2, detalle, ref);
        for (const parte of [quien, uno(r, personas)]) verdad.set(cobro(d, importe, parte, ref), linea);
      } else if (suerte < 0.26) {
        // Pagó dos veces y se registró una.
        verdad.set(cobro(d, importe, quien, ref), entro(d, importe, detalle, ref));
        entro(llega, importe, detalle, numerar(d));
      } else if (suerte < 0.29) {
        // Llegó otro monto.
        cobro(d, importe, quien, ref);
        entro(llega, importe - 500, detalle, ref);
      } else if (suerte < 0.31) {
        // El banco lo devolvió.
        entro(d, importe, detalle, ref);
        entro(llega, -importe, `REVERSION ${detalle}`, ref);
        cobro(d, importe, quien, ref);
      } else verdad.set(cobro(d, importe, quien, escrita()), entro(llega, importe, detalle, ref));
      previa = ref;
    }
    if (d % 7 === 0) entro(d, -350, 'COMISION MANTENIMIENTO', numerar(d));
  }
  banco.sort((a, b) => a.fecha.localeCompare(b.fecha));
  banco.reduce((saldo, linea) => (linea.saldo = saldo + linea.importe), 150_000);
  const presentes = new Set(libro.flatMap((item) => item.personas));
  const alias = personas
    .filter(({ id }) => presentes.has(id))
    .flatMap((p): Alias[] => {
      const suyo = { id: p.id, nombres: p.nombres, apellidos: p.apellidos, rol: 'alumno' as const };
      if (!p.padre?.registrado) return [suyo];
      return [
        suyo,
        { id: p.id, nombres: p.padre.nombres, apellidos: p.padre.apellidos, rol: 'padre o tutor del alumno' },
      ];
    });
  return {
    banco,
    libro,
    alias,
    pagadores: [],
    verdad,
    copiados: copiados(banco, libro, verdad, verdadera),
  };
}

/** Lo que nadie podría notar con esos datos: el número escrito es, exacto, el de otro pago del mismo monto. */
function copiados(banco: Real[], libro: ItemLibro[], verdad: Map<string, string>, refs: Map<string, string>) {
  const ajenos = new Set<string>();
  for (const item of libro) {
    const escrita = item.respaldos[0]?.referencia;
    const linea = banco.find((b) => refs.get(b.id) === escrita && b.importe === item.importe);
    if (linea && verdad.get(item.id) !== linea.id) ajenos.add(item.id);
  }
  return ajenos;
}

export const entradaDe = (m: Mundo, banco: LineaBanco[] = m.banco): Entrada => ({
  banco,
  libro: m.libro,
  alias: m.alias,
  pagadores: m.pagadores,
  conceptos: [],
  usadas: new Set(),
  feriados: new Set(),
  ventana: 7,
  hasta: '2026-06-30',
  dias_aviso: 3,
});

/** ¿Une exactamente lo que de verdad fue el mismo dinero? */
export function acierta(p: Propuesta, m: Mundo): boolean {
  const esperado = new Set(p.banco.flatMap((b) => [...m.verdad].filter(([, linea]) => linea === b).map(([l]) => l)));
  return (
    p.libro.length === esperado.size &&
    p.libro.every((l) => esperado.has(l) && p.banco.includes(m.verdad.get(l) as string)) &&
    p.banco.every((b) => p.libro.some((l) => m.verdad.get(l) === b))
  );
}
