import { HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';

export type Fila = Record<string, unknown>;

export type ClaseAsiento =
  | 'APERTURA_INICIAL'
  | 'AJUSTE'
  | 'CIERRE_RESULTADOS'
  | 'CIERRE_BALANCE'
  | 'APERTURA'
  | 'TRASLADO';

export type EstadoGestion = 'ABIERTA' | 'CERRADA' | 'REABIERTA';

export interface Gestion {
  id_gestion: string;
  anio: number;
  fecha_inicio: string;
  fecha_fin: string;
  estado: EstadoGestion;
  version_fila: number;
  es_primera: boolean;
}

export interface Mes {
  id: string;
  codigo: string;
  estado: string;
}

/** Cómo se registra cada asiento del paquete. Los subtipos están reservados en la base (migración 080). */
export const ASIENTOS_DE_CIERRE: Record<string, { subTipo: string; titulo: string; glosa: (anio: number) => string }> =
  {
    CIERRE_RESULTADOS: {
      subTipo: 'CIERRE_RESULTADOS',
      titulo: 'Cierre de ingresos y gastos',
      glosa: (anio) => `Cierre de resultados de la gestión ${anio}`,
    },
    CIERRE_BALANCE: {
      subTipo: 'CIERRE_BALANCE',
      titulo: 'Cierre del balance',
      glosa: (anio) => `Cierre del balance de la gestión ${anio}`,
    },
    APERTURA: {
      subTipo: 'APERTURA_GESTION',
      titulo: 'Apertura de la gestión siguiente',
      glosa: (anio) => `Balance de apertura con los saldos de la gestión ${anio}`,
    },
    TRASLADO: {
      subTipo: 'TRASLADO_RESULTADO',
      titulo: 'Traslado del resultado a resultados acumulados',
      glosa: (anio) => `Traslado del resultado de la gestión ${anio}`,
    },
  };

export function conflicto(code: string, message: string, datos?: Fila): ErrorNegocio {
  return new ErrorNegocio(HttpStatus.CONFLICT, message, { code, datos });
}

export function yaCerrada(gestion: Gestion): ErrorNegocio {
  return conflicto('GESTION_CERRADA', `La gestión ${gestion.anio} ya está cerrada.`);
}

export function invalido(field: string, message: string, code = 'DATO_INVALIDO', index?: number): ErrorNegocio {
  return new ErrorNegocio(HttpStatus.BAD_REQUEST, message, { code, field, index });
}

export function noCumple(field: string, message: string, code: string, index?: number): ErrorNegocio {
  return new ErrorNegocio(HttpStatus.UNPROCESSABLE_ENTITY, message, { code, field, index });
}

/** Los asientos de una gestión no se registran sin poder reconocer un reenvío. */
export function exigirSolicitud(solicitud: SolicitudIdempotente): string {
  if (!solicitud.clave) {
    throw invalido('Idempotency-Key', 'Falta el identificador del envío. Actualiza la página.', 'DATO_OBLIGATORIO');
  }
  if (!solicitud.idUsuario) throw invalido('usuario', 'No se pudo identificar quién registra.', 'DATO_OBLIGATORIO');
  return solicitud.idUsuario;
}

export function leerId(valor: unknown, campo: string): string {
  const texto = String(valor ?? '').trim();
  if (/^[1-9]\d{0,17}$/.test(texto)) return texto;
  throw invalido(campo, 'El registro indicado no es válido.');
}

export function leerMotivo(valor: unknown, campo = 'motivo', maximo = 500): string {
  const texto = typeof valor === 'string' ? valor.trim() : '';
  if (texto.length >= 3 && texto.length <= maximo) return texto;
  const code = texto ? 'DATO_INVALIDO' : 'DATO_OBLIGATORIO';
  throw invalido(campo, `Escribe el motivo, con entre 3 y ${maximo} letras.`, code);
}

export interface Linea {
  id_cuenta: string;
  debe: string;
  haber: string;
}

const IMPORTE = /^\d{1,13}(\.\d{1,2})?$/;

/** Céntimos enteros: sumar 500 importes en coma flotante no da el total exacto. */
function centimos(valor: unknown, campo: string, index: number): number {
  if (valor === undefined || valor === null || valor === '') return 0;
  const texto = String(valor).trim();
  if (!['string', 'number'].includes(typeof valor) || !IMPORTE.test(texto)) {
    throw invalido(
      campo,
      `Fila ${index + 1}: el importe tiene que ser positivo, con hasta dos decimales.`,
      undefined,
      index,
    );
  }
  const [entero, decimales = ''] = texto.split('.');
  return Number(entero) * 100 + Number(decimales.padEnd(2, '0'));
}

const aTexto = (valor: number) => `${Math.floor(valor / 100)}.${String(valor % 100).padStart(2, '0')}`;

/** Líneas de un asiento escrito a mano: un importe por línea, sin cuentas repetidas y cuadradas. */
export function leerLineas(valor: unknown, cuentasUnicas: boolean): Linea[] {
  if (!Array.isArray(valor) || valor.length < 2) {
    throw invalido('lineas', 'Hacen falta al menos dos cuentas.', 'DATO_OBLIGATORIO');
  }
  if (valor.length > 1000) throw invalido('lineas', 'Un asiento admite hasta 1000 líneas.');
  const vistas = new Set<string>();
  let diferencia = 0;
  const lineas = valor.map((linea: Fila | null, index) => {
    const idCuenta = String(linea?.id_cuenta ?? '').trim();
    if (!/^[1-9]\d{0,17}$/.test(idCuenta)) {
      throw invalido('id_cuenta', `Fila ${index + 1}: elige la cuenta.`, 'DATO_OBLIGATORIO', index);
    }
    if (cuentasUnicas && vistas.has(idCuenta)) {
      throw noCumple('id_cuenta', `Fila ${index + 1}: esa cuenta ya está en el balance.`, 'CUENTA_REPETIDA', index);
    }
    vistas.add(idCuenta);
    const [debe, haber] = [centimos(linea?.debe, 'debe', index), centimos(linea?.haber, 'haber', index)];
    if (debe > 0 === haber > 0) {
      throw invalido(
        'debe',
        `Fila ${index + 1}: escribe un importe en debe o en haber, no en los dos.`,
        undefined,
        index,
      );
    }
    diferencia += debe - haber;
    return { id_cuenta: idCuenta, debe: aTexto(debe), haber: aTexto(haber) };
  });
  if (diferencia !== 0) {
    throw noCumple(
      'lineas',
      `No cuadra: hay una diferencia de Bs ${aTexto(Math.abs(diferencia))}.`,
      'ASIENTO_NO_CUADRA',
    );
  }
  return lineas;
}
