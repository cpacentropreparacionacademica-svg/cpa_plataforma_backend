import { NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { conflicto, Fila, invalido, leerId } from '../gestion/gestion.comun';
import { Formato } from './extracto/formato';

export interface CuentaBancaria {
  id: string;
  nombre: string;
  terminacion: string | null;
  desde: string | null;
  saldo_inicial: number | null;
  formato: Formato | null;
  dias_aviso: number;
  dias_ventana: number;
  activa: boolean;
  version_fila: number;
  conciliado_hasta: string | null;
  /** Cuenta contable donde se asienta lo que nace del extracto. */
  principal: string | null;
}

/** Céntimos enteros → texto con dos decimales, como todos los importes de la API. */
export const aTexto = (centimos: number): string => (Math.round(centimos) / 100).toFixed(2);
export const aTextoONulo = (centimos: number | null): string | null => (centimos === null ? null : aTexto(centimos));
/** Expresión SQL que devuelve céntimos enteros: caben de sobra en un número de JavaScript. */
export const CENTIMOS = (columna: string) => `(${columna} * 100)::float8`;

const IMPORTE = /^-?\d{1,13}(\.\d{1,2})?$/;

export function leerBs(valor: unknown, campo: string): number {
  const texto = ['string', 'number'].includes(typeof valor) ? String(valor).trim() : '';
  if (!IMPORTE.test(texto)) throw invalido(campo, 'Escribe un importe en bolivianos, con hasta dos decimales.');
  return Math.round(Number(texto) * 100);
}

export function leerEntero(valor: unknown, campo: string, minimo: number, maximo: number): number {
  const numero = typeof valor === 'number' ? valor : Number(typeof valor === 'string' && valor.trim() ? valor : NaN);
  if (Number.isInteger(numero) && numero >= minimo && numero <= maximo) return numero;
  throw invalido(campo, `Tiene que ser un número entre ${minimo} y ${maximo}.`);
}

export function leerIds(valor: unknown, campo: string, maximo = 500): string[] {
  if (valor === undefined || valor === null) return [];
  if (!Array.isArray(valor) || valor.length > maximo) throw invalido(campo, `Envía una lista de hasta ${maximo}.`);
  const ids = valor.map((id) => leerId(id, campo));
  if (new Set(ids).size !== ids.length) throw invalido(campo, 'Hay movimientos repetidos en la lista.');
  return ids;
}

export function leerLista(valor: unknown, campo: string, maximo: number): Fila[] {
  if (!Array.isArray(valor) || !valor.length) throw invalido(campo, 'Elige al menos uno.', 'DATO_OBLIGATORIO');
  if (valor.length > maximo) throw invalido(campo, `Envía hasta ${maximo} por vez.`);
  if (valor.some((fila) => !fila || typeof fila !== 'object')) throw invalido(campo, 'La lista no es válida.');
  return valor as Fila[];
}

export function leerMes(valor: unknown): string {
  const texto = String(valor ?? '');
  if (/^20\d{2}-(0[1-9]|1[0-2])$/.test(texto)) return `${texto}-01`;
  throw invalido('mes', 'Indica el mes como año y mes: 2026-06.');
}

export const finDeMes = (mes: string): string => {
  const [anio, numero] = mes.split('-').map(Number);
  return new Date(Date.UTC(anio, numero, 0)).toISOString().slice(0, 10);
};

/** `bloquear`: quien sube, empareja, deshace, cierra o reabre esta cuenta va de a uno. */
export async function leerCuenta(manager: EntityManager, valor: unknown, bloquear = false): Promise<CuentaBancaria> {
  const id = leerId(valor, 'id_cuenta_bancaria');
  if (bloquear) await manager.query(`SELECT contabilidad.fn_conciliacion_turno($1)`, [id]);
  const [cuenta] = (await manager.query(
    `SELECT b.id_cuenta_bancaria::text AS id, b.nombre, b.terminacion, b.desde::text, ${CENTIMOS('b.saldo_inicial')} AS saldo_inicial,
            b.formato, b.dias_aviso, b.dias_ventana, b.activa, b.version_fila,
            contabilidad.fn_conciliado_hasta(b.id_cuenta_bancaria)::text AS conciliado_hasta,
            (SELECT l.id_cuenta::text FROM contabilidad.cuenta_bancaria_libro l
              WHERE l.id_cuenta_bancaria = b.id_cuenta_bancaria AND l.principal) AS principal
       FROM contabilidad.cuenta_bancaria b WHERE b.id_cuenta_bancaria = $1`,
    [id],
  )) as CuentaBancaria[];
  if (!cuenta) throw new NotFoundException('No existe esa cuenta bancaria.');
  if (bloquear && !cuenta.activa) throw conflicto('CUENTA_INACTIVA', 'Esa cuenta bancaria está desactivada.');
  return cuenta;
}

export const CAMBIO_MIENTRAS_TANTO =
  'Alguien registró movimientos mientras revisabas. Vuelve a cargar las propuestas y confirma otra vez.';
