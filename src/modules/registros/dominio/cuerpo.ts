import { HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { esFechaValida, hoyLaPaz } from '../../../common/utils/fecha-negocio.util';

type Fila = Record<string, unknown>;

const HORA = /^([01]\d|2[0-3]):([0-5]\d)(:00)?$/;
const DECIMAL = /^\d{1,14}(\.\d+)?$/;
/** Cien millones: más que eso es un error de tecleo, y rompería las sumas de lo que ya estaba bien. */
const MAXIMO = 100_000_000;
const ID = /^[1-9]\d{0,17}$/;
const { BAD_REQUEST, UNPROCESSABLE_ENTITY } = HttpStatus;

/**
 * Lee lo que envía una tarea. Cada error nombra el campo con la misma ruta que usa la pantalla
 * (`responsables.0.telefono`), para mostrarlo junto a él.
 */
export class Cuerpo {
  private constructor(
    private readonly datos: Fila,
    private readonly ruta = '',
  ) {}

  static de(valor: unknown): Cuerpo {
    return new Cuerpo(esObjeto(valor) ? valor : {});
  }

  campo(nombre: string): string {
    return `${this.ruta}${nombre}`;
  }

  /** Un grupo de datos. Si no llegó, `undefined`: esa parte de la tarea no se pidió. */
  parte(nombre: string): Cuerpo | undefined {
    const valor = this.datos[nombre];
    if (vacio(valor)) return undefined;
    if (!esObjeto(valor)) throw this.invalido(nombre, 'Los datos enviados no tienen un formato válido.');
    return new Cuerpo(valor, `${this.campo(nombre)}.`);
  }

  lista(nombre: string, maximo: number): Cuerpo[] {
    const valor = this.datos[nombre];
    if (vacio(valor)) return [];
    if (!Array.isArray(valor) || valor.length > maximo || !valor.every(esObjeto)) {
      throw this.invalido(nombre, `Envía una lista de ${maximo} como máximo.`);
    }
    return valor.map((fila, i) => new Cuerpo(fila, `${this.campo(nombre)}.${i}.`));
  }

  fechas(nombre: string, maximo: number): string[] {
    const valor = this.datos[nombre];
    if (vacio(valor)) return [];
    if (!Array.isArray(valor) || valor.length > maximo || !valor.every(esFechaValida)) {
      throw this.invalido(nombre, 'Una de las fechas no es válida.');
    }
    return valor as string[];
  }

  texto(nombre: string, maximo: number): string | null {
    const valor = this.datos[nombre];
    if (vacio(valor)) return null;
    if (typeof valor !== 'string') throw this.invalido(nombre, 'Este dato debe ser un texto.');
    const texto = valor.normalize('NFC').trim().replace(/\s+/g, ' ');
    if (texto.length > maximo) throw this.invalido(nombre, `Este dato admite hasta ${maximo} letras.`);
    return texto || null;
  }

  textoObligatorio(nombre: string, maximo: number, mensaje: string): string {
    return this.texto(nombre, maximo) ?? this.falta(nombre, mensaje);
  }

  id(nombre: string): string | null {
    const valor = this.datos[nombre];
    if (vacio(valor)) return null;
    if (!['string', 'number'].includes(typeof valor) || !ID.test(String(valor))) {
      throw this.invalido(nombre, 'Vuelve a elegirlo de la lista.');
    }
    return String(valor);
  }

  idObligatorio(nombre: string, mensaje: string): string {
    return this.id(nombre) ?? this.falta(nombre, mensaje);
  }

  entero(nombre: string, minimo: number, maximo: number): number | null {
    const valor = this.datos[nombre];
    if (vacio(valor)) return null;
    const numero = Number(valor);
    if (
      ['string', 'number'].includes(typeof valor) &&
      Number.isInteger(numero) &&
      numero >= minimo &&
      numero <= maximo
    ) {
      return numero;
    }
    throw this.invalido(nombre, `Escribe un número entero de ${minimo} a ${maximo}.`);
  }

  /** Importe o cantidad con sus decimales exactos, como texto. Nunca pasa por coma flotante. */
  decimal(nombre: string, { decimales = 2, positivo = false } = {}): string | null {
    const valor = this.datos[nombre];
    if (vacio(valor)) return null;
    const texto = ['string', 'number'].includes(typeof valor) ? String(valor).trim() : '';
    const sobran = (texto.split('.')[1] ?? '').replace(/0+$/, '').length > decimales;
    if (!DECIMAL.test(texto) || sobran) {
      throw this.invalido(nombre, `Escribe un número sin signo, con ${decimales} decimales como máximo.`);
    }
    if (Number(texto) >= MAXIMO) throw this.invalido(nombre, 'Es demasiado grande. Revisa la cantidad.');
    if (positivo && Number(texto) === 0) throw this.invalido(nombre, 'Debe ser mayor que cero.');
    return texto;
  }

  decimalObligatorio(nombre: string, mensaje: string, opciones?: { decimales?: number; positivo?: boolean }): string {
    return this.decimal(nombre, opciones) ?? this.falta(nombre, mensaje);
  }

  fecha(nombre: string): string | null {
    const valor = this.datos[nombre];
    if (vacio(valor)) return null;
    if (esFechaValida(valor)) return valor;
    throw this.error(nombre, 'La fecha no es válida.', 'FECHA_INVALIDA', BAD_REQUEST);
  }

  /** Fecha de un documento: un año mal tecleado (1906, 2206) lo dejaría perdido. Hasta `maxima`, si se dice. */
  fechaDeDocumento(nombre: string, maxima?: string): string | null {
    const fecha = this.fecha(nombre);
    if (!fecha) return null;
    const enDosAnios = hoyLaPaz(new Date(Date.now() + 731 * 86_400_000));
    if (fecha >= '2000-01-01' && fecha <= (maxima ?? enDosAnios)) return fecha;
    const mensaje = maxima && fecha > maxima && fecha <= enDosAnios ? 'Ese día todavía no llegó.' : 'Revisa el año.';
    throw this.error(nombre, mensaje, 'FECHA_INVALIDA', UNPROCESSABLE_ENTITY);
  }

  hora(nombre: string): string {
    const valor = this.datos[nombre];
    if (vacio(valor)) this.falta(nombre, 'Falta la hora.');
    if (typeof valor === 'string' && HORA.test(valor)) return valor.slice(0, 5);
    throw this.error(nombre, 'La hora no es válida.', 'FECHA_INVALIDA', BAD_REQUEST);
  }

  opcion<T extends string>(nombre: string, valores: readonly T[]): T | null {
    const valor = this.datos[nombre];
    if (vacio(valor)) return null;
    const elegido = valores.find((opcion) => opcion === valor);
    if (elegido) return elegido;
    throw this.error(nombre, 'Elige una de las opciones de la lista.', 'OPCION_NO_VALIDA', UNPROCESSABLE_ENTITY);
  }

  opcionObligatoria<T extends string>(nombre: string, valores: readonly T[], mensaje: string): T {
    return this.opcion(nombre, valores) ?? this.falta(nombre, mensaje);
  }

  /** Llegó, aunque sea vacío: `[]` es quitar todo, no decir nada es dejarlo igual. */
  lleva(nombre: string): boolean {
    return this.datos[nombre] !== undefined && this.datos[nombre] !== null;
  }

  si(nombre: string): boolean {
    return this.datos[nombre] === true;
  }

  falta(nombre: string, mensaje: string): never {
    throw this.error(nombre, mensaje, 'DATO_OBLIGATORIO', BAD_REQUEST);
  }

  error(nombre: string, mensaje: string, code: string, status: HttpStatus): ErrorNegocio {
    return new ErrorNegocio(status, mensaje, { code, field: this.campo(nombre) });
  }

  private invalido(nombre: string, mensaje: string): ErrorNegocio {
    return this.error(nombre, mensaje, 'DATO_INVALIDO', BAD_REQUEST);
  }
}

/**
 * Lo que solo falta si la pantalla abierta es la de antes: ahí no hay dónde elegirlo, así que se dice
 * qué hacer en vez de pedir un dato que la persona no ve.
 */
export const PANTALLA_ANTERIOR =
  'Esta tarea cambió y ahora pregunta algo más. No se guardó nada: vuelve a cargar la página en unos minutos y regístralo de nuevo.';

const vacio = (valor: unknown) =>
  valor === undefined || valor === null || (typeof valor === 'string' && valor.trim() === '');
const esObjeto = (valor: unknown): valor is Fila =>
  Boolean(valor) && typeof valor === 'object' && !Array.isArray(valor);
