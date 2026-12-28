import { HttpStatus } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { exigirFechaContable } from '../../../common/utils/fecha-negocio.util';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { conflicto, falta, hoyDe, regla } from '../cobros.comun';
import { DeclaracionFila, sumar } from './declaraciones.lectura';
import { claveDeAnticipo } from './pagado-en-caja';

/** La clase que cambia de estado con su cobro. Una cancelada sigue cancelada, y una matrícula no tiene clase. */
export const citaDe = ({ origen, id_cita }: Pick<DeclaracionFila, 'origen' | 'id_cita'>): string | null =>
  origen === 'CANCELACION_TARDIA' ? null : id_cita;

export const glosaDe = ({ numero, numero_clase, materia, curso, fecha }: DeclaracionFila): string =>
  (curso
    ? [numero, `matrícula en ${curso.grupo}`, `del ${fecha}`]
    : [numero, numero_clase, materia?.nombre, `clase del ${fecha}`]
  )
    .filter(Boolean)
    .join(' · ')
    .slice(0, 300);

/**
 * Con el mes cerrado el tutor ya no puede corregir su clase: observada o devuelta, se quedaría así. Una matrícula sí se
 * corrige, y se asienta con fecha de hoy.
 */
export async function exigirQueSeCorrija(manager: EntityManager, { origen, fecha }: DeclaracionFila) {
  if (origen !== 'MATRICULA') await manager.query(`SELECT contabilidad.fn_exigir_periodo_abierto($1::date)`, [fecha]);
}

/** La de la clase o la matrícula. Otra solo se admite después, para no reabrir un periodo que ya se cerró. */
export async function fechaContable(
  manager: EntityManager,
  fila: DeclaracionFila,
  pedida?: string | null,
): Promise<string> {
  if (!pedida) return fila.fecha;
  const fecha = exigirFechaContable(pedida, 'fecha_contable');
  if (fecha >= fila.fecha && fecha <= (await hoyDe(manager))) return fecha;
  throw new ErrorNegocio(HttpStatus.UNPROCESSABLE_ENTITY, `La fecha contable va del ${fila.fecha} a hoy.`, {
    code: 'FECHA_INVALIDA',
    field: 'fecha_contable',
  });
}

/**
 * Igual, contando con lo pagado por adelantado en caja: un anticipo asentado después de la clase no puede
 * gastarse antes de existir, y uno sin check todavía no está en los libros. Con los alumnos bloqueados.
 */
export async function fechaConAnticipo(
  manager: EntityManager,
  fila: DeclaracionFila,
  pedida?: string | null,
): Promise<string> {
  const usan = fila.alumnos.filter(({ saldo_a_favor }) => aCentavos(saldo_a_favor) > 0).map(({ id }) => id);
  if (!usan.length) return fechaContable(manager, fila, pedida);
  const [{ ultimo, sin_revisar }] = (await manager.query(
    `SELECT MAX(fecha_contable)::text AS ultimo, COALESCE(array_agg(DISTINCT numero::text) FILTER (WHERE NOT revisado), '{}') AS sin_revisar
       FROM contabilidad.v_anticipo_de_clase WHERE id_cita = $1 AND id_estudiante = ANY ($2::bigint[])`,
    [claveDeAnticipo(fila), usan],
  )) as Array<{ ultimo: string | null; sin_revisar: string[] }>;
  if (sin_revisar.length) {
    throw conflicto(
      'COBRO_POR_REVISAR',
      `Parte de ${fila.numero} se pagó en caja en ${sin_revisar.join(', ')}, que todavía no tiene el check. Revisa primero ese cobro.`,
      { cobros: sin_revisar },
    );
  }
  const fecha = await fechaContable(manager, fila, pedida ?? (ultimo && ultimo > fila.fecha ? ultimo : null));
  if (!ultimo || ultimo <= fecha) return fecha;
  throw regla(
    'FECHA_INVALIDA',
    'fecha_contable',
    `Lo que se pagó en caja de ${fila.numero} se asentó el ${ultimo}: elige esa fecha contable o una posterior.`,
  );
}

export async function alumnosDe(manager: EntityManager, ids: string[]): Promise<string[]> {
  const filas = (await manager.query(
    `SELECT DISTINCT a.id_estudiante::text AS id FROM contabilidad.declaracion_alumno a
       JOIN contabilidad.declaracion_cobro d USING (id_declaracion, version) WHERE d.id_declaracion = ANY ($1::bigint[])`,
    [ids],
  )) as Array<{ id: string }>;
  return filas.map(({ id }) => id);
}

/** Confirmar con más o menos efectivo del declarado exige decir por qué. En una matrícula no se puede: se observa. */
export function motivoDeDiferencia(
  { numero, origen, alumnos }: DeclaracionFila,
  efectivo: string,
  motivo?: string | null,
): string | null {
  const [declarado, contado] = [sumar(alumnos, 'efectivo'), aCentavos(efectivo)];
  if (declarado === contado) return null;
  if (origen === 'MATRICULA') {
    const mensaje = `Se declararon Bs ${aImporte(declarado)} en efectivo y contaste Bs ${aImporte(contado)}. Observa ${numero} para que se corrija el cobro.`;
    throw regla('IMPORTE_NO_COINCIDE', 'efectivo_recibido', mensaje);
  }
  if (motivo) return motivo;
  const diferencia = `${contado < declarado ? 'Faltan' : 'Sobran'} Bs ${aImporte(Math.abs(contado - declarado))}`;
  throw falta('motivo_diferencia', `${diferencia} de efectivo en ${numero}. Escribe por qué.`);
}
