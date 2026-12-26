import { EntityManager } from 'typeorm';
import { invalido, noCumple } from '../gestion/gestion.comun';

export const CLASES: Record<string, string> = {
  COMISION: 'Comisión del banco',
  ITF: 'Impuesto a las transacciones (ITF)',
  TRASPASO: 'Traspaso entre cuentas',
  INTERES: 'Intereses del banco',
  OTRO: 'Movimiento del banco',
};

type Tipo = 'GASTO' | 'INGRESO' | 'PASIVO' | 'DISPONIBLE';
interface Admitidas {
  entra: Tipo[];
  sale: Tipo[];
}
const COSTO_DEL_BANCO: Admitidas = { entra: ['GASTO', 'PASIVO'], sale: ['GASTO', 'PASIVO'] };
/** Contra qué se registra cada cosa, según entre o salga dinero. Lo demás se asienta a mano y luego se empareja. */
const ADMITIDAS: Record<string, Admitidas> = {
  // Si el banco la devuelve, vuelve a la misma cuenta.
  COMISION: COSTO_DEL_BANCO,
  ITF: COSTO_DEL_BANCO,
  TRASPASO: { entra: ['DISPONIBLE'], sale: ['DISPONIBLE'] },
  INTERES: { entra: ['INGRESO'], sale: ['GASTO', 'PASIVO'] },
  // Una salida puede ser la devolución de un ingreso.
  OTRO: { entra: ['INGRESO', 'PASIVO'], sale: ['GASTO', 'INGRESO', 'PASIVO'] },
};
const NOMBRES: Record<Tipo, string> = {
  GASTO: 'gasto',
  INGRESO: 'ingreso',
  PASIVO: 'pasivo',
  DISPONIBLE: 'caja o banco',
};
const SUJETOS: Record<string, [entra: string, sale: string]> = {
  COMISION: ['Una comisión del banco', 'Una comisión del banco'],
  ITF: ['El ITF', 'El ITF'],
  TRASPASO: ['Un traspaso', 'Un traspaso'],
  INTERES: ['Un interés ganado', 'Un interés cobrado por el banco'],
  OTRO: ['Un depósito', 'Una salida del banco'],
};

/** `importe`: positivo si entró dinero. Sin él (una regla), basta con que sirva en alguno de los dos sentidos. */
export async function exigirCuentaDeLaClase(
  manager: EntityManager,
  clase: string,
  idCuenta: string,
  importe?: number,
): Promise<void> {
  const [cuenta] = (await manager.query(
    `SELECT CASE WHEN c.codigo LIKE '1.1.01.%' THEN 'DISPONIBLE' ELSE g.sub_tipo END AS tipo
       FROM contabilidad.cuenta c JOIN contabilidad.grupo_cuenta g USING (id_grupo_cuenta) WHERE c.id_cuenta = $1`,
    [idCuenta],
  )) as Array<{ tipo: string }>;
  if (!cuenta) throw invalido('id_cuenta', 'La cuenta contable elegida no existe.');
  const { entra, sale } = ADMITIDAS[clase];
  const tipos = importe === undefined ? [...new Set([...entra, ...sale])] : importe > 0 ? entra : sale;
  if ((tipos as string[]).includes(cuenta.tipo)) return;
  const sujeto = SUJETOS[clase][importe !== undefined && importe > 0 ? 0 : 1];
  const nombres = tipos.map((tipo) => NOMBRES[tipo]);
  const lista = nombres.length > 1 ? `${nombres.slice(0, -1).join(', de ')} o de ${nombres.at(-1)}` : nombres[0];
  throw noCumple('id_cuenta', `${sujeto} se registra en una cuenta de ${lista}.`, 'CUENTA_NO_CORRESPONDE');
}
