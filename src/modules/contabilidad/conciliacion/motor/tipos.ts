export type Nivel = 'SEGURO' | 'PROBABLE';

/** Importes en céntimos. Positivo: entra al banco. */
export interface LineaBanco {
  id: string;
  fecha: string;
  importe: number;
  referencia: string | null;
  detalle: string | null;
}
/** Una referencia escrita en CPA y cuánto respalda, si se sabe. */
export interface Respaldo {
  referencia: string;
  importe: number | null;
}
export interface Alias {
  /** Persona de quien es el dinero en el libro: el alumno, aunque pague su padre. */
  id: string;
  nombres: string;
  apellidos: string;
  rol: 'alumno' | 'padre o tutor del alumno' | 'tutor' | 'empleado' | 'proveedor';
  /** Paga por más de un alumno: su nombre solo no dice por cuál. */
  compartido?: boolean;
}
export interface ItemLibro {
  id: string;
  /** DECLARACION: cobro por QR que el tutor declaró, o que se cobró en caja, y contabilidad todavía no confirma. No se empareja: se avisa. */
  clase: 'ASIENTO' | 'DECLARACION';
  /** Declaración que contabilidad ya devolvió u observó: se está revisando y no hace falta avisar. */
  devuelta?: boolean;
  id_documento: string;
  numero: string | null;
  fecha: string;
  importe: number;
  glosa: string | null;
  respaldos: Respaldo[];
  personas: string[];
  /** Está en la cuenta de cobros por QR. */
  qr: boolean;
  /** Documento que este asiento anula. */
  revierte: string | null;
}
export interface ReglaPagador {
  id: string;
  patron: string;
  id_persona: string;
  veces: number;
}
export interface ReglaConcepto {
  id: string;
  patron: string;
  clase: string;
  id_cuenta: string;
}
export interface Entrada {
  banco: LineaBanco[];
  libro: ItemLibro[];
  alias: Alias[];
  pagadores: ReglaPagador[];
  conceptos: ReglaConcepto[];
  /** Referencias que ya respaldan un emparejamiento confirmado. */
  usadas: Set<string>;
  feriados: Set<string>;
  /** Días de diferencia tolerados. */
  ventana: number;
  /** Último día con extracto y días que se espera un QR: antes no se puede decir que no llegó. */
  hasta: string | null;
  dias_aviso: number;
}
export interface Propuesta {
  clave: string;
  nivel: Nivel;
  puntaje: number;
  /** POR_CONFIRMAR: el dinero llegó, pero el cobro declarado todavía no se confirmó en Cobros. */
  tipo: 'PAREJA' | 'ANULADO_EN_LIBRO' | 'POR_CONFIRMAR';
  banco: string[];
  libro: string[];
  razones: string[];
  /** Hay otra opción igual de buena: elige una persona. */
  empate: boolean;
  alternativas: Array<{ banco: string[]; libro: string[]; razones: string[] }>;
}
export interface AsientoSugerido {
  id_movimiento_banco: string;
  clase: string;
  id_cuenta: string | null;
  id_regla: string | null;
  razon: string;
}
export type TipoAviso = 'QR_SIN_LLEGAR' | 'MONTO_DISTINTO' | 'REFERENCIA_REPETIDA' | 'POSIBLE_DUPLICADO';
export interface Aviso {
  tipo: TipoAviso;
  clave: string;
  texto: string;
  banco: string[];
  libro: string[];
}
export interface Resultado {
  propuestas: Propuesta[];
  asientos: AsientoSugerido[];
  /** Cuántos movimientos del otro lado tienen el mismo monto y una fecha cercana. */
  sin_pareja: { banco: Array<{ id: string; candidatos: number }>; libro: Array<{ id: string; candidatos: number }> };
  avisos: Aviso[];
}
