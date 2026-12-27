import { aMinutos, aMomento, diaDeSemana, diasEntre, sumarDias, terminaDe } from '../dominio/fechas';
import type { Plan, Repeticion } from '../dominio/tipos';
import type { CambiosCitaAgendaDto } from '../dto/citas.dto';
import type { AlumnoFila, CitaFila, SerieNueva } from './citas.repository';
import type { PrecioAlumno } from './precios.service';
import type { SesionAgenda } from './sesion-agenda.service';

/** Los alumnos que siguen en la cita. */
export const presentes = (cita: Pick<CitaFila, 'alumnos'>) =>
  cita.alumnos.filter(({ estado }) => estado !== 'RETIRADO').map(({ id_estudiante }) => id_estudiante);

export const planDe = (cita: CitaFila): Plan => ({
  fecha: cita.inicio.slice(0, 10),
  inicio: aMinutos(cita.inicio.slice(11)),
  fin: aMinutos(cita.fin.slice(11)),
  idTutor: cita.id_tutor,
  idAula: cita.id_aula,
  idMateria: cita.id_materia_tree,
  alumnos: presentes(cita),
});

/** Para avisar a quien la tenía y a quien la recibe. */
export const ladoDe = ({ id_cita, id_tutor, inicio, fin }: CitaFila) => ({
  id: id_cita,
  tutor: id_tutor,
  inicio,
  fin,
});

export type Rebaja = Pick<AlumnoFila, Extract<keyof AlumnoFila, `descuento_${string}`>>;
export const SIN_REBAJA: Rebaja = {
  descuento_monto: null,
  descuento_motivo: null,
  descuento_por: null,
  descuento_motivo_codigo: null,
  descuento_autorizado: null,
  descuento_rechazado: null,
  descuento_resuelto_por: null,
  descuento_resuelto_motivo: null,
};
const CAMPOS_REBAJA = Object.keys(SIN_REBAJA) as Array<keyof Rebaja>;

export const alumnoNuevo = (id_estudiante: string, precio: PrecioAlumno): AlumnoFila => ({
  id_estudiante,
  estado: 'PROGRAMADO',
  ...precio,
  cargo: null,
  ...SIN_REBAJA,
});

/** La rebaja acordada con ese alumno: sigue siendo la misma si la clase se mueve. */
export const rebajaDe = (alumno: Rebaja | undefined): Rebaja =>
  alumno ? (Object.fromEntries(CAMPOS_REBAJA.map((campo) => [campo, alumno[campo]])) as unknown as Rebaja) : SIN_REBAJA;

/** Columnas que solo se llenan si pasa algo fuera de lo normal. */
export const SIN_NOVEDAD = {
  atraso_motivo: null,
  atraso_por: null,
  atraso_registrado: null,
  cancelacion_motivo: null,
  cancelacion_detalle: null,
  cancelacion_fuera_de_plazo: null,
  pago_tutor_cargo: null,
  id_cita_anterior: null,
  reprogramacion_motivo: null,
};

export const columnasDe = (plan: Plan) => ({
  id_tutor: plan.idTutor,
  id_aula: plan.idAula,
  id_materia_tree: plan.idMateria,
  inicio: aMomento(plan.fecha, plan.inicio),
  fin: aMomento(plan.fecha, plan.fin),
});

/** La primera clase siempre cuenta, así que su día es parte de la serie. */
export const conSuDia = (dias: number[], plan: Pick<Plan, 'fecha'>) =>
  [...new Set([...dias, diaDeSemana(plan.fecha)])].sort((a, b) => a - b);

/** La serie que se guarda para una repetición con esas fechas. */
export function serieNueva(repeticion: Repeticion, fechas: string[]): SerieNueva {
  const { fin, tras } = terminaDe(repeticion);
  return {
    dias: conSuDia(repeticion.dias, { fecha: fechas[0] }),
    hasta: fin ?? fechas[fechas.length - 1],
    cada_semanas: repeticion.cada_semanas ?? 1,
    termina_tras: tras,
  };
}

export const REGISTRAR_PASADA = 'SERVICIOS_EDUCATIVOS.CITA.REGISTRAR_PASADA';

/** Solo coordinación registra una clase que ya pasó, y de una en una. */
export const permitePasado = (sesion: SesionAgenda, clases: number) =>
  !sesion.soloLoMio && clases === 1 && sesion.puede(REGISTRAR_PASADA);

/** Cómo estaba una cita y cómo quedaría. */
export interface Movimiento {
  previo: Plan;
  plan: Plan;
}

export interface Paso extends Movimiento {
  antes: CitaFila;
}

/** Cómo quedaría cada cita alcanzada. `fecha`: la nueva de la tocada, ya comprobada. */
export function pasosDe(
  tocada: CitaFila,
  citas: CitaFila[],
  cambios: CambiosCitaAgendaDto,
  fecha: string | undefined,
): Paso[] {
  const corre = fecha ? diasEntre(tocada.inicio.slice(0, 10), fecha) : 0;
  // La hora se corre lo mismo en todas: una que ya se había movido conserva su diferencia.
  const { inicio, fin } = planDe(tocada);
  const correInicio = cambios.hora_inicio ? aMinutos(cambios.hora_inicio) - inicio : 0;
  const correFin = cambios.hora_fin ? aMinutos(cambios.hora_fin) - fin : 0;
  // Quién entra y quién sale de la tocada. Las demás conservan lo que se cambió solo en ellas.
  const estaban = presentes(tocada);
  const entran = cambios.alumnos?.filter((id) => !estaban.includes(id)) ?? [];
  const salen = cambios.alumnos ? estaban.filter((id) => !cambios.alumnos?.includes(id)) : [];
  return citas.map((antes) => {
    const previo = planDe(antes);
    return {
      antes,
      previo,
      plan: {
        fecha: sumarDias(previo.fecha, corre),
        inicio: previo.inicio + correInicio,
        fin: previo.fin + correFin,
        idTutor: cambios.id_tutor ?? previo.idTutor,
        idAula: cambios.id_aula ?? previo.idAula,
        idMateria: cambios.id_materia ?? previo.idMateria,
        alumnos: [...new Set([...previo.alumnos.filter((id) => !salen.includes(id)), ...entran])],
      },
    };
  });
}

const mismo = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));
export const seMueve = ({ previo, plan }: Movimiento) =>
  previo.fecha !== plan.fecha || previo.inicio !== plan.inicio || previo.fin !== plan.fin;
export const empiezaAntes = ({ previo, plan }: Movimiento) =>
  previo.fecha !== plan.fecha || previo.inicio !== plan.inicio;
const cambiaRecurso = ({ previo, plan }: Movimiento) =>
  previo.idTutor !== plan.idTutor || previo.idAula !== plan.idAula;

/** ¿Son la misma materia, aunque sea otro tema? */
export type MismaMateria = (a: string, b: string) => boolean;

/** Precio nuevo si cambia fecha, duración, materia o tutor. Si no, cada quien conserva el suyo. */
export const cambiaPrecio = ({ previo, plan }: Movimiento, misma: MismaMateria) =>
  previo.fecha !== plan.fecha ||
  previo.fin - previo.inicio !== plan.fin - plan.inicio ||
  !misma(previo.idMateria, plan.idMateria) ||
  previo.idTutor !== plan.idTutor;

/** El pago por hora del tutor queda congelado mientras no cambien el tutor ni la fecha. */
export const cambiaPago = ({ previo, plan }: Movimiento) =>
  previo.fecha !== plan.fecha || previo.idTutor !== plan.idTutor;

/**
 * Qué lugares debe tener libres un cambio; lo usan igual `revisar` y el guardado. Lo que no se
 * mueve no se vuelve a comprobar: un bloqueo puesto después sobre la clase no debe impedir
 * corregir su materia.
 */
export function lugaresPorComprobar(pasos: Movimiento[], nuevas: Plan[], ahora: string, pasadoPermitido: boolean) {
  const movidas = pasos.filter((paso) => seMueve(paso) || cambiaRecurso(paso));
  // Con la clase en su hora y sin terminar, cambiar de aula o de tutor todavía sirve.
  const enSuHora = movidas.every((paso) => !empiezaAntes(paso) && aMomento(paso.plan.fecha, paso.plan.fin) > ahora);
  const conAlumnos = pasos
    .filter((paso) => !movidas.includes(paso) && !mismo(paso.previo.alumnos, paso.plan.alumnos))
    .map(({ plan, previo }) => ({
      ...plan,
      // Sin tutor ni aula: solo se comprueba a quien se agrega.
      idTutor: '0',
      idAula: '0',
      alumnos: plan.alumnos.filter((id) => !previo.alumnos.includes(id)),
    }));
  return [
    {
      planes: [...movidas.map(({ plan }) => plan), ...nuevas],
      permitePasado: pasadoPermitido || (enSuHora && !nuevas.length),
    },
    { planes: conAlumnos, permitePasado: true },
  ].filter(({ planes }) => planes.length);
}
