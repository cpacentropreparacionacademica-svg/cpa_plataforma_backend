import { BadRequestException, HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../errors/error-negocio';
import { SENSITIVE_FIELDS } from '../security/sensitive-fields';
import { etiquetaCampo } from './database-error-mensajes';
import { aHoraDeNegocio, exigirFecha, hoyLaPaz } from './fecha-negocio.util';
import { normalizarMotivoClase } from './motivo-clase.util';

interface Columna {
  columnName: string;
  isNullable: boolean;
  dataType: string;
  hasDefault: boolean;
}

interface Tabla {
  schema: string;
  tableName: string;
}

const CAMPOS_DE_AUDITORIA = new Set([
  'fecha_registro',
  'fecha_modificacion',
  'version_registro',
  'id_usuario_creador',
  'id_usuario_modificacion',
  'user_id_creacion',
  'user_id_modificacion',
  'created_at',
  'updated_at',
  'deleted_at',
  // La gobierna el cambio de clave, no la edición del usuario.
  'debe_cambiar_contrasena',
]);

const LIMITE_POR_DEFECTO = 20;
const LIMITE_MAXIMO = 100;

const estaVacio = (valor: unknown) => valor === null || (typeof valor === 'string' && valor.trim() === '');

/**
 * Convierte el cuerpo de la solicitud en los valores que se guardan.
 *
 *   - campo ausente: no se toca;
 *   - `null`, `""` o solo espacios: se vacía (NULL). Si la columna es obligatoria, 400;
 *   - al crear, un vacío en una columna con valor por defecto deja que la base lo ponga;
 *   - fechas y horas: ver `fecha-negocio.util.ts`.
 *
 * Los campos que no son columnas de la tabla se ignoran, y los de auditoría también: quién y
 * cuándo los pone el servidor.
 */
export function prepararPayload(
  tabla: Tabla,
  payload: Record<string, unknown>,
  columnas: Columna[],
  modo: 'crear' | 'actualizar',
): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new BadRequestException('El cuerpo de la solicitud debe ser un objeto JSON válido.');
  }

  // Estas columnas no figuran en `columnas`; se rechazan para no ignorar el intento en silencio.
  for (const campo of SENSITIVE_FIELDS) {
    if (!payload[campo]) continue;
    throw new ErrorNegocio(HttpStatus.BAD_REQUEST, `El campo ${campo} no se puede modificar desde aquí.`, {
      code: 'DATO_INVALIDO',
      field: campo,
    });
  }

  const autor = columnaDeAutor(columnas);
  const resultado: Record<string, unknown> = {};
  for (const columna of columnas) {
    const { columnName } = columna;
    const valor = payload[columnName];
    if (valor === undefined) continue;
    if (CAMPOS_DE_AUDITORIA.has(columnName) || columnName === autor) continue;

    if (!estaVacio(valor)) {
      resultado[columnName] = convertir(tabla, columna, valor);
    } else if (modo === 'crear' && columna.hasDefault) {
      continue;
    } else if (columna.isNullable) {
      resultado[columnName] = null;
    } else {
      throw new ErrorNegocio(HttpStatus.BAD_REQUEST, `El campo ${etiquetaCampo(columnName)} es obligatorio.`, {
        code: 'DATO_OBLIGATORIO',
        field: columnName,
      });
    }
  }
  if (modo === 'crear' && tabla.tableName === 'clase_por_hora') exigirMotivoDeAtraso(resultado);
  return resultado;
}

/** Registrar ya cerrada una clase de otro día es lo mismo que cerrarla tarde: se dice por qué. */
function exigirMotivoDeAtraso(clase: Record<string, unknown>): void {
  if (clase.estado_operativo !== 'CERRADA' || String(clase.hora_llegada).slice(0, 10) >= hoyLaPaz()) return;
  if (String(clase.atraso_motivo ?? '').trim().length >= 3) return;
  throw new ErrorNegocio(HttpStatus.UNPROCESSABLE_ENTITY, 'Esta clase es de otro día: escribe por qué se cierra tarde.', {
    code: 'DATO_OBLIGATORIO',
    field: 'atraso_motivo',
  });
}

/** Unas tablas guardan quién creó la fila en `id_usuario_creador` y otras, más antiguas, en `id_usuario`. */
export function columnaDeAutor(columnas: ReadonlyArray<{ columnName: string }>): string | undefined {
  const tiene = (nombre: string) => columnas.some(({ columnName }) => columnName === nombre);
  if (tiene('id_usuario_creador')) return 'id_usuario_creador';
  return tiene('id_usuario') && tiene('id_usuario_modificacion') ? 'id_usuario' : undefined;
}

/** PostgreSQL también acepta 'NaN', '0x1' o '1_0'. Un NaN guardado contamina todas las sumas. */
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

function convertir(tabla: Tabla, columna: Columna, valor: unknown): unknown {
  const { columnName, dataType } = columna;
  if (dataType === 'timestamp without time zone') return aHoraDeNegocio(valor, columnName);
  if (dataType === 'date') {
    // El frontend a veces devuelve la fecha con hora (`2026-06-25T00:00:00.000Z`).
    const texto = valor instanceof Date ? valor.toISOString() : String(valor).trim();
    return exigirFecha(/^\d{4}-\d{2}-\d{2}T/.test(texto) ? texto.slice(0, 10) : texto, columnName);
  }
  if (['numeric', 'double precision', 'real'].includes(dataType) && !DECIMAL.test(String(valor).trim())) {
    throw new ErrorNegocio(HttpStatus.BAD_REQUEST, `${etiquetaCampo(columnName)} debe ser un número.`, {
      code: 'DATO_INVALIDO',
      field: columnName,
    });
  }
  if (tabla.tableName === 'clase_por_hora' && columnName === 'motivo') return normalizarMotivoClase(valor);
  return valor;
}

/** Lee `limit`, `page` y `offset`. Un valor que no es número es un 400, no un 500. */
export function leerPaginacion(query: Record<string, unknown>): { limit: number; offset: number } {
  const limit = Math.min(leerEntero(query.limit, 'limit') || LIMITE_POR_DEFECTO, LIMITE_MAXIMO);
  const page = leerEntero(query.page, 'page') || 1;
  const offset = leerEntero(query.offset, 'offset') ?? (page - 1) * limit;
  return { limit, offset };
}

function leerEntero(valor: unknown, nombre: string): number | undefined {
  if (valor === undefined || valor === null || valor === '') return undefined;
  const numero = Number(valor);
  if (Number.isSafeInteger(numero) && numero >= 0) return numero;
  throw new ErrorNegocio(HttpStatus.BAD_REQUEST, `El parámetro ${nombre} debe ser un número entero positivo.`, {
    code: 'PARAMETRO_INVALIDO',
    field: nombre,
  });
}
