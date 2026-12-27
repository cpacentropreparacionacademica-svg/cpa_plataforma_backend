export const DIAS = ['lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado', 'domingo'] as const;
export type Dia = (typeof DIAS)[number];

export interface Turno {
  dia: Dia;
  desde: string;
  hasta: string;
}

export interface Sesion {
  fecha: string;
  desde: string;
  hasta: string;
}

/** Cómo se repite un curso, igual que un evento de calendario. */
export interface Regla {
  turnos: Turno[];
  cadaSemanas: number;
  /** Último día posible. Con `tras`, hasta dónde se busca. */
  fin: string;
  /** Número de clases. `null`: hasta `fin`. */
  tras: number | null;
  /** Días que le tocarían y no tienen clase. */
  sin: string[];
  /** Desde cuándo rige: «cada 2 semanas» se cuenta desde esa semana. Sin él, desde la primera fecha. */
  base?: string | null;
}

const UN_DIA = 86_400_000;
const NOMBRES = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
/** Días desde el lunes 5 de enero de 1970: así cada semana empieza en lunes. */
const numeroDe = (fecha: string) => Date.parse(`${fecha}T00:00:00Z`) / UN_DIA - 4;
const fechaDe = (numero: number) => new Date((numero + 4) * UN_DIA).toISOString().slice(0, 10);
const resto = (valor: number, entre: number) => ((valor % entre) + entre) % entre;
const semanaDe = (numero: number) => Math.floor(numero / 7);

/** El turno que le toca a un día, si es de la repetición. No mira cuándo termina ni los días sin clase. */
export function turnoDe(
  { turnos, cadaSemanas, base }: Pick<Regla, 'turnos' | 'cadaSemanas' | 'base'>,
  fecha: string,
): Turno | undefined {
  const numero = numeroDe(fecha);
  if (base && resto(semanaDe(numero) - semanaDe(numeroDe(base)), cadaSemanas)) return undefined;
  return turnos.find(({ dia }) => dia === DIAS[resto(numero, 7)]);
}

/** Las clases de una regla desde un día. `omitir`: las que no cuentan, por ejemplo porque ya pasaron. */
export function clasesDe(regla: Regla, desde: string, omitir: (sesion: Sesion) => boolean = () => false): Sesion[] {
  const libres = new Set(regla.sin);
  const conBase = { ...regla, base: regla.base ?? desde };
  const sesiones: Sesion[] = [];
  const ultimo = numeroDe(regla.fin);
  for (let numero = numeroDe(desde); numero <= ultimo && sesiones.length !== regla.tras; numero += 1) {
    const fecha = fechaDe(numero);
    const turno = turnoDe(conBase, fecha);
    if (!turno) continue;
    const sesion = { fecha, desde: turno.desde, hasta: turno.hasta };
    if (!libres.has(sesion.fecha) && !omitir(sesion)) sesiones.push(sesion);
  }
  return sesiones;
}

/** Cada día de la semana elegido, de la primera a la última fecha. */
export const sesionesDe = (turnos: Turno[], inicio: string, fin: string, sin: string[] = []): Sesion[] =>
  clasesDe({ turnos, cadaSemanas: 1, fin, tras: null, sin }, inicio);

/** Los días de la regla cuando todo el curso se corre. */
export const correrDia = (dia: Dia, dias: number): Dia => DIAS[resto(DIAS.indexOf(dia) + dias, 7)];

/** Al correrse, ¿todos los días siguen en la misma semana? Si no, «cada 2 semanas» ya no los describe. */
export const siguenJuntos = (turnos: Turno[], dias: number): boolean =>
  new Set(turnos.map(({ dia }) => semanaDe(DIAS.indexOf(dia) + dias))).size < 2;

const enumerar = (partes: string[]) =>
  partes.length < 2 ? partes.join('') : `${partes.slice(0, -1).join(', ')} y ${partes[partes.length - 1]}`;

/** «Cada 2 semanas: martes y jueves de 08:00 a 10:00, 12 clases». */
export function describir({
  turnos,
  cadaSemanas,
  fin,
  tras,
}: Pick<Regla, 'turnos' | 'cadaSemanas' | 'tras'> & { fin: string | null }) {
  const porHora = new Map<string, string[]>();
  for (const { dia, desde, hasta } of turnos) {
    const horas = `de ${desde} a ${hasta}`;
    porHora.set(horas, [...(porHora.get(horas) ?? []), NOMBRES[DIAS.indexOf(dia)]]);
  }
  const dias = [...porHora].map(([horas, nombres]) => `${enumerar(nombres)} ${horas}`).join('; ');
  const cada = cadaSemanas === 1 ? 'Cada semana' : `Cada ${cadaSemanas} semanas`;
  const hasta = fin ? `, hasta el ${fin.split('-').reverse().join('/')}` : '';
  return `${cada}: ${dias}${tras ? `, ${tras} ${tras === 1 ? 'clase' : 'clases'}` : hasta}`;
}
