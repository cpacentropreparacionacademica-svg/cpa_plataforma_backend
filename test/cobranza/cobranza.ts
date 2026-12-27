import type { Ventanilla } from '../cobro-unico/ventanilla';
import type { Fila } from '../etapa1/entorno';

export const OTRO = { tipo: 'CARGO', clase: 'OTRO', concepto: 'Fotocopias', importe: '20.00' };
export const ANTERIOR = { tipo: 'CARGO', clase: 'ANTERIOR', concepto: 'Clases de diciembre', importe: '300.00' };
/** La cuenta general de clientes: lo que se debe sin decir quién. */
export const GENERAL = '1.1.02.01.001';

export const ingresos = async (s: Ventanilla): Promise<string> =>
  (
    await s.e.sql(
      `SELECT COALESCE(SUM(m.haber - m.debe), 0)::numeric(12,2)::text AS n FROM contabilidad.transaccion_movimiento_cuenta m
         JOIN contabilidad.cuenta c USING (id_cuenta) WHERE c.codigo LIKE '4%'`,
    )
  )[0].n;

/** Una deuda anterior ya en los libros. */
export async function deudaAnterior(s: Ventanilla, id: string, importe: string, desde: string): Promise<Fila> {
  const renglones = [{ ...ANTERIOR, importe, fecha_origen: desde }];
  const cobro = await s.cobrarOk({ id_estudiante: id, renglones, debe: importe }, s.contador2);
  const { status, body } = await s.revisar(cobro.id);
  if (status !== 200) throw new Error(JSON.stringify(body));
  const { pendientes } = await s.leer(`deudas/${id}`);
  return { ...cobro, id_partida: pendientes.find(({ documento }: Fila) => documento === cobro.numero).id };
}

export function leerCsv(texto: string): { titulos: string[]; filas: Fila[]; resumen: Map<string, string[]> } {
  const celdas = texto
    .replace('\uFEFF', '')
    .trimEnd()
    .split('\r\n')
    .map((fila) => fila.split(';').map((celda) => celda.replace(/^"|"$/g, '')));
  const corte = celdas.findIndex((fila) => fila.every((celda) => !celda));
  const [titulos, ...filas] = celdas.slice(0, corte);
  return {
    titulos,
    filas: filas.map((fila) => Object.fromEntries(titulos.map((titulo, i) => [titulo, fila[i]]))),
    resumen: new Map(celdas.slice(corte + 1).map((fila) => [fila[0], fila.slice(1, 3)])),
  };
}
