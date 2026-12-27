import { HttpStatus } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { falta, regla } from '../cobros.comun';
import { coberturaDeClases } from '../paquetes/cobertura';
import type { RenglonDto } from './cobro.dto';
import type { Contexto, Renglon } from './cobro-renglones.service';

/** La clase que se paga por adelantado. Cuánto se le puede cobrar lo dice `exigirPorPagar`. */
export async function renglonDeClase(
  db: EntityManager,
  { id_cita }: RenglonDto,
  importe: number,
  alumno: string | null,
  index: number,
): Promise<Renglon> {
  if (!id_cita) throw falta('id_cita', 'Elige la clase.', index);
  const [clase] = (await db.query(
    `SELECT c.estado, to_char(c.inicio, 'DD/MM/YYYY HH24:MI') AS cuando, COALESCE(m.nombre, 'Clase') AS materia
       FROM servicios_educativos.cita c JOIN servicios_educativos.cita_estudiante a USING (id_cita)
       LEFT JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
      WHERE c.id_cita = $1 AND a.id_estudiante = $2 AND a.estado <> 'RETIRADO' AND c.estado_registro = 'Activo'`,
    [id_cita, alumno],
  )) as Array<{ estado: string; cuando: string; materia: string }>;
  if (!clase) throw regla('REFERENCIA_INEXISTENTE', 'id_cita', 'Esa clase no es de este alumno.', index);
  if (clase.estado !== 'PROGRAMADA' && clase.estado !== 'EN_CURSO') {
    const mensaje = 'Esa clase ya se cerró o se canceló: si debe algo, está en sus deudas.';
    throw regla('REGLA_NO_CUMPLIDA', 'id_cita', mensaje, index);
  }
  const concepto = `Anticipo de ${clase.materia} · ${clase.cuando}`;
  return { tipo: 'CLASE', concepto: concepto.slice(0, 300), importe, id_cita };
}

/**
 * Lo que cubren las horas compradas no se cobra otra vez en dinero, tampoco si el paquete va en este mismo
 * cobro. Con el alumno bloqueado, nadie más toca sus paquetes ni sus anticipos mientras tanto.
 */
export async function exigirPorPagar(
  db: EntityManager,
  renglones: Renglon[],
  { alumno, fecha, idCobro }: Pick<Contexto, 'alumno' | 'fecha' | 'idCobro'>,
): Promise<void> {
  if (!alumno || !renglones.some(({ tipo }) => tipo === 'CLASE')) return;
  const nuevas = renglones.flatMap(({ paquete }) =>
    paquete ? [{ minutos: paquete.minutos, desde: fecha, vence: paquete.vence }] : [],
  );
  const conservados = renglones.flatMap(({ id_paquete_alumno }) => id_paquete_alumno ?? []);
  const cobertura = await coberturaDeClases(db, alumno, { idCobro: idCobro ?? null, conservados, nuevas });
  // Al corregir, lo que este cobro ya había pagado de una clase se puede dejar igual.
  const antes = nuevas.length || !idCobro ? new Map<string, number>() : await yaPagado(db, idCobro);
  for (const [index, { tipo, id_cita, importe, concepto }] of renglones.entries()) {
    if (tipo !== 'CLASE' || !id_cita) continue;
    const { por_pagar = '0.00', cubierta = 'NO' } = cobertura.get(id_cita) ?? {};
    const tope = Math.max(aCentavos(por_pagar), antes.get(id_cita) ?? 0);
    if (importe <= tope) continue;
    const clase = concepto.replace(/^Anticipo de /, '');
    if (cubierta === 'TODA') {
      const mensaje = 'Las horas de su paquete ya cubren esa clase: no se cobra otra vez.';
      throw new ErrorNegocio(HttpStatus.CONFLICT, mensaje, {
        ...{ code: 'CUBIERTA_POR_PAQUETE', field: 'id_cita', index },
        datos: { id_cita, clase, cubierta, por_pagar: '0.00' },
      });
    }
    const conHoras = cubierta === 'PARTE' ? 'Su paquete cubre una parte: para' : 'Para';
    const mensaje = tope
      ? `${conHoras} ${clase} faltan Bs ${aImporte(tope)}. Lo demás ponlo como anticipo.`
      : 'Esa clase ya está pagada por adelantado.';
    throw regla('PAGO_MAYOR_A_LA_CLASE', 'importe', mensaje, index, {
      ...{ faltan: aImporte(tope), id_cita, clase, cubierta, por_pagar: aImporte(tope) },
    });
  }
}

async function yaPagado(db: EntityManager, idCobro: string): Promise<Map<string, number>> {
  const filas = (await db.query(
    `SELECT r.id_cita::text, r.importe::text FROM contabilidad.cobro_caja_renglon r JOIN contabilidad.cobro_caja c USING (id_cobro, version)
      WHERE c.id_cobro = $1 AND r.tipo = 'CLASE'`,
    [idCobro],
  )) as Array<{ id_cita: string; importe: string }>;
  return new Map(filas.map(({ id_cita, importe }) => [id_cita, aCentavos(importe)]));
}
