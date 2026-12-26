import { HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../../common/errors/error-negocio';

export const ESTADOS_TUTORIAL = ['pendiente', 'en_progreso', 'completado', 'omitido'] as const;

/** Avance de un usuario en un tutorial, con los nombres que usa la pantalla. */
export interface ProgresoTutorial {
  tutorial_id: string;
  version: string;
  estado: string;
  paso_actual_id: string | null;
  paso_actual_indice: number;
  fecha_inicio: string | null;
  fecha_fin: string | null;
  fecha_ultima_interaccion: string;
  repeticiones: number;
}

const IDENTIFICADOR = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,19}$/;
const INSTANTE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const MAXIMO_ENTERO = 100_000;

function rechazar(field: string, message: string): never {
  throw new ErrorNegocio(HttpStatus.BAD_REQUEST, message, { code: 'DATO_INVALIDO', field });
}

const vacio = (valor: unknown) => valor === undefined || valor === null || valor === '';

function texto(valor: unknown, field: string, forma: RegExp): string {
  if (typeof valor !== 'string' || !forma.test(valor)) rechazar(field, 'El avance del tutorial no es válido.');
  return valor;
}

function entero(valor: unknown, field: string): number {
  if (vacio(valor)) return 0;
  if (typeof valor !== 'number' || !Number.isInteger(valor) || valor < 0 || valor > MAXIMO_ENTERO) {
    rechazar(field, 'El avance del tutorial debe usar números enteros, desde 0.');
  }
  return valor;
}

function instante(valor: unknown, field: string): string | null {
  if (vacio(valor)) return null;
  const fecha = typeof valor === 'string' && INSTANTE.test(valor) ? new Date(valor) : new Date(NaN);
  const anio = fecha.getTime() ? fecha.getUTCFullYear() : 0;
  if (anio < 2000 || anio > 2100) rechazar(field, 'Una de las fechas del avance no es válida.');
  return fecha.toISOString();
}

export function leerIdTutorial(valor: unknown): string {
  return texto(valor, 'tutorial_id', IDENTIFICADOR);
}

/** Valida campo por campo: nada de lo que llega se guarda sin forma ni tamaño conocidos. */
export function leerProgreso(tutorialId: string, cuerpo: unknown): ProgresoTutorial {
  if (!cuerpo || typeof cuerpo !== 'object' || Array.isArray(cuerpo)) {
    rechazar('tutorial_id', 'El avance del tutorial no es válido.');
  }
  const datos = cuerpo as Record<string, unknown>;
  const tutorial_id = leerIdTutorial(tutorialId);
  if (!vacio(datos.tutorial_id) && datos.tutorial_id !== tutorial_id) {
    rechazar('tutorial_id', 'El avance corresponde a otro tutorial.');
  }
  if (!(ESTADOS_TUTORIAL as readonly unknown[]).includes(datos.estado)) {
    rechazar('estado', 'El estado del tutorial no es válido.');
  }
  return {
    tutorial_id,
    version: texto(datos.version, 'version', VERSION),
    estado: datos.estado as string,
    paso_actual_id: vacio(datos.paso_actual_id) ? null : texto(datos.paso_actual_id, 'paso_actual_id', IDENTIFICADOR),
    paso_actual_indice: entero(datos.paso_actual_indice, 'paso_actual_indice'),
    fecha_inicio: instante(datos.fecha_inicio, 'fecha_inicio'),
    fecha_fin: instante(datos.fecha_fin, 'fecha_fin'),
    fecha_ultima_interaccion:
      instante(datos.fecha_ultima_interaccion, 'fecha_ultima_interaccion') ?? new Date().toISOString(),
    repeticiones: entero(datos.repeticiones, 'repeticiones'),
  };
}
