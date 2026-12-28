export type TipoAviso =
  | 'CLASE_PRONTO'
  | 'CLASE_EMPIEZA'
  | 'CLASE_NO_INICIO'
  | 'FALTA_ASISTENCIA'
  | 'FALTA_CERRAR'
  | 'CURSO_TERMINA';

export interface ClaseAvisada {
  origen: 'CITA' | 'SESION' | 'CURSO';
  id: string;
  id_enlace: string;
  /** La materia o el curso. Nunca un alumno. */
  nombre: string;
  aula: string | null;
  /** Solo en CLASE_NO_INICIO: qué lo impidió. */
  detalle: 'OTRA_CLASE' | 'MES_CERRADO' | 'TERMINO' | null;
  propia: boolean;
  como_tutor: boolean;
}
export interface PorAvisar {
  id_persona: string;
  tipo: TipoAviso;
  hora: string;
  hoy: string;
  vence: string;
  clases: ClaseAvisada[];
}

const NOMBRES = 3;
export const recortar = (texto: string, largo: number) =>
  texto.length > largo ? `${texto.slice(0, largo - 1)}…` : texto;

/** Por qué no inició, para una clase y para una entre varias. */
const MOTIVO: Record<string, [string, string]> = {
  OTRA_CLASE: ['el tutor tiene otra clase abierta', 'tutor en otra clase'],
  MES_CERRADO: ['el mes ya está cerrado', 'mes cerrado'],
  TERMINO: ['pasó su hora sin iniciarse', 'pasó su hora'],
};
const SIN_MOTIVO: [string, string] = ['no se pudo iniciar sola', 'no se pudo iniciar'];
const motivoDe = ({ detalle }: ClaseAvisada) => (detalle && MOTIVO[detalle]) || SIN_MOTIVO;

function enumerar(clases: ClaseAvisada[], conMotivo: boolean): string {
  const nombres = clases
    .slice(0, NOMBRES)
    .map((clase) => recortar(clase.nombre, 60) + (conMotivo ? ` (${motivoDe(clase)[1]})` : ''));
  const faltan = clases.length - nombres.length;
  return faltan ? `${nombres.join(', ')} y ${faltan} más` : nombres.join(', ').replace(/, ([^,]*)$/, ' y $1');
}

/**
 * Lo que lee la persona, en la bandeja y en la pantalla bloqueada. Sin nombres de personas ni importes:
 * cualquiera puede ver un teléfono sobre la mesa.
 */
export function redactar({ tipo, hora, hoy, clases }: Omit<PorAvisar, 'vence'>): { titulo: string; texto: string } {
  const [clase] = clases;
  const varias = clases.length > 1;
  const cual = recortar(clase.nombre, 80) + (clase.aula ? ` en ${recortar(clase.aula, 60)}` : '');
  const dia = `${hora.slice(8, 10)}/${hora.slice(5, 7)}`;
  const cuando = `las ${hora.slice(11, 16)}${hora.slice(0, 10) === hoy ? '' : ` del ${dia}`}`;
  const lista = varias ? enumerar(clases, tipo === 'CLASE_NO_INICIO') : '';
  const cuantas = `${clases.length} clases`;
  switch (tipo) {
    case 'CLASE_PRONTO':
      return varias
        ? { titulo: `${cuantas} a ${cuando}`, texto: `${lista}.` }
        : { titulo: `Clase a ${cuando}`, texto: `${clase.propia ? 'Tu clase: ' : ''}${cual}.` };
    case 'CLASE_EMPIEZA':
      return varias
        ? { titulo: `Empiezan ${cuantas}`, texto: `${lista}.` }
        : {
            titulo: clase.propia ? 'Tu clase empieza' : 'Empieza una clase',
            texto: `${cual}.${clase.propia && clase.origen === 'SESION' ? ' Marca quién vino.' : ''}`,
          };
    case 'CLASE_NO_INICIO':
      return varias
        ? { titulo: `${cuantas} sin iniciar`, texto: `${lista}, de ${cuando}. Revísalas en el calendario.` }
        : {
            titulo: 'Clase sin iniciar',
            texto: `${cual}, de ${cuando}: ${motivoDe(clase)[0]}. Revísala en el calendario.`,
          };
    case 'FALTA_ASISTENCIA':
      return varias
        ? { titulo: 'Falta la asistencia', texto: `${lista}: terminaron a ${cuando} y nadie marcó quién vino.` }
        : { titulo: 'Falta la asistencia', texto: `${cual}: terminó a ${cuando} y nadie marcó quién vino.` };
    case 'FALTA_CERRAR':
      return varias
        ? { titulo: `${cuantas} por cerrar`, texto: `${lista}: terminaban a ${cuando} y siguen abiertas.` }
        : { titulo: 'Falta cerrar la clase', texto: `${cual}: terminaba a ${cuando} y sigue abierta.` };
    case 'CURSO_TERMINA': {
      const termina = hora.slice(0, 10) < hoy ? 'terminó' : 'termina';
      return varias
        ? {
            titulo: `${clases.length} cursos por renovar`,
            texto: `${lista}: ${termina === 'termina' ? 'terminan' : 'terminaron'} el ${dia}. Prepara los grupos siguientes.`,
          }
        : { titulo: `Un curso ${termina} el ${dia}`, texto: `${cual}. Prepara el grupo siguiente.` };
    }
  }
}

/** A dónde lleva. Con varias, al calendario de ese día. */
export function enlaceDe({ hora, clases }: Pick<PorAvisar, 'hora' | 'clases'>): string {
  if (clases.length > 1) return `/calendario?fecha=${hora.slice(0, 10)}`;
  const [{ origen, id_enlace, como_tutor }] = clases;
  if (origen === 'CITA') return `/calendario?cita=${id_enlace}`;
  return como_tutor ? `/tutor/cursos/${id_enlace}` : `/calendario?curso=${id_enlace}`;
}
