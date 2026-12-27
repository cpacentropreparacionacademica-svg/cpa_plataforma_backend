export type EstadoCita =
  | 'PROGRAMADA'
  | 'EN_CURSO'
  | 'POR_CONFIRMAR'
  | 'OBSERVADA'
  | 'CONFIRMADA'
  | 'REPROGRAMADA'
  | 'CANCELADA'
  | 'NO_ASISTIO';

export type AlcanceSerie = 'ESTA' | 'SIGUIENTES' | 'TODAS';

/** Cómo se repite una clase; 1 = lunes. Termina en `termina` o, como antes, en `hasta`. */
export interface Repeticion {
  dias: number[];
  cada_semanas?: number;
  hasta?: string;
  termina?: { fecha?: string | null; tras?: number | null } | null;
  excepto?: string[];
}

/** Una clase por guardar o por mover. Las horas son minutos desde la medianoche de `fecha`. */
export interface Plan {
  fecha: string;
  inicio: number;
  fin: number;
  idTutor: string;
  idAula: string;
  idMateria: string;
  alumnos: string[];
}

export type TipoRecurso = 'TUTOR' | 'AULA' | 'ALUMNO';
export type TipoChoque = TipoRecurso | 'BLOQUEO' | 'PASADO';

export interface Ocupado {
  tipo: TipoRecurso;
  idRecurso: string;
  fecha: string;
  inicio: number;
  fin: number;
  bloqueo: boolean;
}

export interface Choque {
  fecha: string;
  tipo: TipoChoque;
  recurso?: { tipo: TipoRecurso; id: string };
  inicio: number;
  fin: number;
}

export interface Reglas {
  hora_apertura: string;
  hora_cierre: string;
  minutos_antes_iniciar: number;
  minutos_espera_falta: number;
  horas_aviso_cancelacion: number;
  porcentaje_cobro_tardio: number;
  porcentaje_pago_tardio: number;
  duracion_minima_minutos: number;
  duracion_maxima_minutos: number;
  serie_max_clases: number;
  serie_max_dias: number;
  minutos_para_deshacer: number;
  /** 0: los paquetes no vencen, salvo que su catálogo diga otra cosa. */
  vigencia_paquete_dias: number;
  /** Hasta cuánto del precio de lista se rebaja sin autorización. */
  rebaja_maxima_porcentaje: number;
}
