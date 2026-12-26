import { Alias, Entrada, ItemLibro, LineaBanco } from '../../../src/modules/contabilidad/conciliacion/motor/tipos';

/** Personas, cobros y movimientos inventados. Con la misma semilla sale siempre lo mismo. */
export interface MovimientoReal {
  fecha: string;
  importe: number;
  referencia: string;
  detalle: string;
  /** Movimientos del libro que este dinero paga de verdad. Vacío: en CPA no está. */
  paga: string[];
}
export interface Mundo {
  movimientos: MovimientoReal[];
  libro: ItemLibro[];
  alias: Alias[];
}

const NOMBRES =
  'Ana María,Juan Carlos,Luis Fernando,María José,Carlos,Mario,María,Daniela,Daniel,Gabriel,Gabriela,Sofía,José Luis,Valentina,Andrés,Ximena,Rodrigo,Camila,Íñigo,Julia,Julio,Paola,Marco Antonio,Lucía,Diego,Fernanda,Nicolás,Adriana,Óscar,Belén'.split(
    ',',
  );
const APELLIDOS =
  'Pérez,Gómez,Rojas,Suárez,Peña,Vaca,Justiniano,Mamani,Quispe,Flores,Gutiérrez,Vargas,Roca,Méndez,Ibáñez,Salvatierra,Antelo,Cuéllar,Choque,Ribera,Núñez,Áñez,Montero,Parada,Saucedo,Zabala,Ortiz,Céspedes,Limpias,Aguilera'.split(
    ',',
  );

export function azar(semilla: number) {
  let estado = semilla >>> 0;
  const siguiente = () => {
    estado = (estado + 0x6d2b79f5) >>> 0;
    let t = Math.imul(estado ^ (estado >>> 15), 1 | estado);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const entero = (min: number, max: number) => min + Math.floor(siguiente() * (max - min + 1));
  return {
    siguiente,
    entero,
    uno: <T>(lista: T[]): T => lista[entero(0, lista.length - 1)],
    si: (p: number) => siguiente() < p,
  };
}

const sumarDias = (fecha: string, dias: number) =>
  new Date(Date.parse(`${fecha}T00:00:00Z`) + dias * 86_400_000).toISOString().slice(0, 10);
const siguienteHabil = (fecha: string) => {
  const dia = new Date(`${fecha}T00:00:00Z`).getUTCDay();
  return sumarDias(fecha, dia === 6 ? 2 : dia === 0 ? 1 : 0);
};
const sinTildes = (texto: string) =>
  texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();

interface Alumno {
  id: string;
  nombres: string;
  apellidos: string;
  padre: { nombres: string; apellidos: string };
}

export function crearMundo(semilla: number, cobros: number, desde = '2026-06-01', dias = 30, salto = 40): Mundo {
  const r = azar(semilla);
  const alumnos: Alumno[] = [];
  const alias: Alias[] = [];
  const familias = Math.max(12, Math.round(cobros / 5));
  for (let f = 0; f < familias; f += 1) {
    const [paterno, materno] = [r.uno(APELLIDOS), r.uno(APELLIDOS)];
    const padre = { nombres: r.uno(NOMBRES), apellidos: `${paterno} ${r.uno(APELLIDOS)}` };
    const hijos = r.si(0.35) ? 2 : 1;
    for (let h = 0; h < hijos; h += 1) {
      const alumno = { id: `a${alumnos.length}`, nombres: r.uno(NOMBRES), apellidos: `${paterno} ${materno}`, padre };
      alumnos.push(alumno);
      alias.push({ id: alumno.id, nombres: alumno.nombres, apellidos: alumno.apellidos, rol: 'alumno' });
      alias.push({ id: alumno.id, ...padre, rol: 'padre o tutor del alumno', compartido: hijos > 1 });
    }
  }
  const tutores = Array.from({ length: 8 }, (_, i) => {
    const tutor = { id: `t${i}`, nombres: r.uno(NOMBRES), apellidos: `${r.uno(APELLIDOS)} ${r.uno(APELLIDOS)}` };
    alias.push({ ...tutor, rol: 'tutor' });
    return tutor;
  });

  const libro: ItemLibro[] = [];
  const movimientos: MovimientoReal[] = [];
  let correlativo = 40210000 + r.entero(0, 9999);
  const referencia = () => String((correlativo += r.entero(1, salto)));
  const asentar = (fecha: string, importe: number, personas: string[], ref: string | null, qr = importe > 0) => {
    const id = String(libro.length + 1);
    const respaldos = ref ? [{ referencia: ref, importe: Math.abs(importe) }] : [];
    libro.push({
      id,
      clase: 'ASIENTO',
      id_documento: `d${id}`,
      numero: null,
      fecha,
      importe,
      glosa: null,
      respaldos,
      personas,
      qr,
      revierte: null,
    });
    return id;
  };
  const escribir = (ref: string): string | null => {
    const suerte = r.siguiente();
    if (suerte < 0.45) return ref;
    if (suerte < 0.55) return `00-${ref.slice(0, 4)} ${ref.slice(4)}`;
    if (suerte < 0.65) return ref.slice(-6);
    if (suerte < 0.72) {
      const lugar = r.entero(1, ref.length - 1);
      return ref.slice(0, lugar) + String((Number(ref[lugar]) + r.entero(1, 8)) % 10) + ref.slice(lugar + 1);
    }
    return null;
  };
  const decirQuien = (a: Alumno): string => {
    const suerte = r.siguiente();
    const quien = suerte < 0.45 ? a.padre : a;
    if (suerte > 0.8)
      return r.uno([
        '',
        'PAGO CLASES',
        'QR SIMPLE',
        sinTildes(`${r.uno(NOMBRES)} ${r.uno(APELLIDOS)} ${r.uno(APELLIDOS)}`),
      ]);
    const nombre = r.si(0.3) ? quien.nombres.split(' ')[0] : quien.nombres;
    const completo = r.si(0.5) ? `${nombre} ${quien.apellidos}` : `${quien.apellidos} ${nombre}`;
    const partes = sinTildes(completo).split(' ');
    if (r.si(0.12)) partes.pop();
    if (r.si(0.1)) partes[0] = partes[0].slice(0, 2) + partes[0].slice(3);
    return partes.join(' ');
  };
  const abonar = (fecha: string, importe: number, ref: string, a: Alumno, paga: string[]) => {
    const detalle =
      `${r.uno(['TRANSF QR DE', 'ABONO QR', 'TRANSFERENCIA RECIBIDA', 'ACH ABONO'])} ${decirQuien(a)}`.trim();
    movimientos.push({
      fecha: siguienteHabil(sumarDias(fecha, r.si(0.25) ? 1 : 0)),
      importe,
      referencia: ref,
      detalle,
      paga,
    });
  };

  for (let i = 0; i < cobros; i += 1) {
    const alumno = r.uno(alumnos);
    const fecha = sumarDias(desde, r.entero(0, dias - 1));
    const importe = r.uno([4000, 4000, 4000, 6000, 8000, 8000, 12000, 10050, 16000]);
    const ref = referencia();
    const suerte = r.siguiente();
    if (suerte < 0.72) abonar(fecha, importe, ref, alumno, [asentar(fecha, importe, [alumno.id], escribir(ref))]);
    else if (suerte < 0.79) {
      // Un solo QR paga a dos: hermanos, o dos clases del mismo alumno.
      const otro = alumnos.find((a) => a !== alumno && a.padre === alumno.padre) ?? alumno;
      const escrita = escribir(ref);
      const ids = [
        asentar(fecha, importe, [alumno.id], escrita),
        asentar(fecha, 4000, [otro.id], r.si(0.7) ? escrita : null),
      ];
      abonar(fecha, importe + 4000, ref, alumno, ids);
    } else if (suerte < 0.83) {
      const id = asentar(fecha, importe, [alumno.id], null);
      abonar(fecha, 2500, ref, alumno, [id]);
      abonar(fecha, importe - 2500, referencia(), alumno, [id]);
    } else if (suerte < 0.88) abonar(fecha, importe, ref, alumno, []);
    else if (suerte < 0.93) asentar(fecha, importe, [alumno.id], r.si(0.6) ? escribir(ref) : null);
    else if (suerte < 0.95) abonar(fecha, importe - 1000, ref, alumno, [asentar(fecha, importe, [alumno.id], ref)]);
    else if (suerte < 0.97) {
      // El mismo comprobante respalda dos cobros: el dinero llegó una sola vez.
      const id = asentar(fecha, importe, [alumno.id], ref);
      asentar(sumarDias(fecha, 1), importe, [r.uno(alumnos).id], ref);
      abonar(fecha, importe, ref, alumno, [id]);
    } else {
      const tutor = r.uno(tutores);
      const pago = r.entero(4, 40) * 2500;
      const id = asentar(fecha, -pago, [tutor.id], null);
      const detalle = `TRANSFERENCIA A ${sinTildes(`${tutor.nombres} ${tutor.apellidos}`)}`;
      movimientos.push({ fecha: siguienteHabil(fecha), importe: -pago, referencia: ref, detalle, paga: [id] });
    }
  }
  for (let i = 0; i < cobros / 20; i += 1) {
    const fecha = siguienteHabil(sumarDias(desde, r.entero(0, dias - 1)));
    const [detalle, importe] = r.uno<[string, number]>([
      ['ITF', -r.entero(1, 90)],
      ['COMISION MANTENIMIENTO DE CUENTA', -1500],
      ['INTERESES GANADOS', r.entero(10, 300)],
    ]);
    movimientos.push({ fecha, importe, referencia: referencia(), detalle, paga: [] });
  }
  movimientos.sort((a, b) => a.fecha.localeCompare(b.fecha));
  return { movimientos, libro, alias };
}

export const entradaDe = (mundo: Mundo, banco: LineaBanco[], extra: Partial<Entrada> = {}): Entrada => ({
  banco,
  libro: mundo.libro,
  alias: mundo.alias,
  pagadores: [],
  conceptos: [],
  usadas: new Set(),
  feriados: new Set(),
  ventana: 7,
  hasta: banco[banco.length - 1]?.fecha ?? null,
  dias_aviso: 3,
  ...extra,
});
