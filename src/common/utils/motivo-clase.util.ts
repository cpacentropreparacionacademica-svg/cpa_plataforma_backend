import { HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../errors/error-negocio';

/**
 * Motivos de clase acordados con el centro. Deben coincidir con la restricción
 * `clase_por_hora_motivo_check`; una prueba compara ambas listas.
 */
export const MOTIVOS_CLASE = [
  'NIVELACIÓN',
  'APOYO',
  'REFORZAMIENTO',
  'AVANCE',
  'RECUPERACIÓN',
  'EXAMEN',
  'PRÁCTICO',
  'OTRO',
] as const;

const sinAcentos = (texto: string) =>
  texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toUpperCase();

const POR_CLAVE = new Map<string, string>(MOTIVOS_CLASE.map((motivo) => [sinAcentos(motivo), motivo]));

/**
 * Acepta el motivo escrito con o sin acento y en cualquier combinación de mayúsculas.
 * Vacío devuelve `undefined`; un motivo desconocido es un error que nombra los válidos.
 */
export function normalizarMotivoClase(valor: unknown, campo = 'motivo'): string | undefined {
  if (valor === undefined || valor === null || String(valor).trim() === '') return undefined;
  const motivo = POR_CLAVE.get(sinAcentos(String(valor)));
  if (motivo) return motivo;
  throw new ErrorNegocio(
    HttpStatus.UNPROCESSABLE_ENTITY,
    `El motivo «${String(valor).slice(0, 40)}» no es válido. Usa: ${MOTIVOS_CLASE.join(', ')}.`,
    { code: 'OPCION_NO_VALIDA', field: campo },
  );
}
