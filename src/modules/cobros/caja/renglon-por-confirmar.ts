import type { EntityManager } from 'typeorm';
import { aCentavos } from '../../agenda/dominio/dinero';
import { Db, falta, nombreDe, regla } from '../cobros.comun';
import type { RenglonDto } from './cobro.dto';
import type { Renglon } from './cobro-renglones.service';

/** Una clase o una matrícula que quedó debiendo y contabilidad todavía no confirmó: aún no es una deuda en libros. */
export interface PorConfirmar {
  tipo: 'CLASE' | 'FALTA' | 'CANCELACION_TARDIA' | 'MATRICULA';
  /** El de la declaración: es el `id_declaracion` del renglón. */
  id: string;
  numero: string;
  concepto: string;
  fecha: string;
  tutor: string | null;
  debe: string;
  /** Lo que falta, sin lo que ya se pagó en caja. */
  por_pagar: string;
}

const CONCEPTO = `CASE d.origen WHEN 'MATRICULA' THEN 'Matrícula en ' || cv.nombre_version ELSE
  CASE d.origen WHEN 'FALTA' THEN 'Falta a ' WHEN 'CANCELACION_TARDIA' THEN 'Cancelación tardía de ' ELSE '' END
    || COALESCE(m.nombre, 'Clase') || ' · ' || to_char(c.inicio, 'DD/MM/YYYY HH24:MI') END`;

/** Quien quedó debiendo algo que contabilidad todavía no confirmó. */
export const DEBE_SIN_CONFIRMAR = (alumno: string) => `SELECT d.id_declaracion, a.debe
  FROM contabilidad.declaracion_alumno a JOIN contabilidad.declaracion_cobro d USING (id_declaracion, version)
 WHERE a.id_estudiante = ${alumno} AND a.debe > 0 AND d.estado IN ('POR_CONFIRMAR', 'OBSERVADA')`;

/** Todas las del alumno, o solo una. */
export function porConfirmar(db: Db, alumno: string, id: string | null = null): Promise<PorConfirmar[]> {
  return db.query(
    `SELECT d.origen AS tipo, d.id_declaracion::text AS id, d.numero, ${CONCEPTO} AS concepto, d.fecha::text,
            CASE WHEN d.id_tutor IS NOT NULL THEN ${nombreDe('pt')} END AS tutor, x.debe::text,
            (x.debe - contabilidad.fn_pagado_en_caja(d.id_declaracion, $1))::numeric(12,2)::text AS por_pagar
       FROM (${DEBE_SIN_CONFIRMAR('$1')}) x JOIN contabilidad.declaracion_cobro d USING (id_declaracion)
       LEFT JOIN servicios_educativos.cita c USING (id_cita)
       LEFT JOIN servicios_educativos.materia_tree m ON m.id_tree = c.id_materia_tree
       LEFT JOIN persona.persona_tutor t ON t.id_tutor = d.id_tutor LEFT JOIN persona.persona pt ON pt.id_persona = t.id_persona
       LEFT JOIN servicios_educativos.inscripcion_curso ic ON ic.id_inscripcion = d.id_inscripcion
       LEFT JOIN servicios_educativos.curso_version cv ON cv.id_curso_version = ic.id_curso_version
      WHERE $2::bigint IS NULL OR d.id_declaracion = $2 ORDER BY d.fecha, d.id_declaracion`,
    [alumno, id],
  ) as Promise<PorConfirmar[]>;
}

/**
 * Entra como anticipo de esa clase o de esa matrícula: al confirmarla cubre lo que debía. Con el turno de la
 * agenda y el alumno bloqueado, nadie la confirma ni la corrige mientras se cobra.
 */
export async function renglonPorConfirmar(
  db: EntityManager,
  { id_declaracion }: RenglonDto,
  importe: number,
  alumno: string,
  index: number,
): Promise<Renglon> {
  if (!id_declaracion) throw falta('id_declaracion', 'Elige qué se está pagando.', index);
  const [fila] = await porConfirmar(db, alumno, id_declaracion);
  if (!fila) {
    const mensaje = 'Eso ya se confirmó o cambió: si todavía debe algo, está en sus deudas.';
    throw regla('REFERENCIA_INEXISTENTE', 'id_declaracion', mensaje, index);
  }
  if (importe > aCentavos(fila.por_pagar)) {
    const mensaje = aCentavos(fila.por_pagar)
      ? `De ${fila.concepto} faltan Bs ${fila.por_pagar}. Lo demás ponlo como anticipo.`
      : `${fila.concepto} ya se pagó en caja y espera el check.`;
    throw regla('PAGO_MAYOR_A_LA_DEUDA', 'importe', mensaje, index, { saldo: fila.por_pagar });
  }
  const [{ id_cita }] = (await db.query(
    `SELECT CASE WHEN origen IN ('CLASE', 'FALTA') THEN id_cita::text END AS id_cita FROM contabilidad.declaracion_cobro WHERE id_declaracion = $1`,
    [id_declaracion],
  )) as Array<{ id_cita: string | null }>;
  const concepto = `${fila.numero} · ${fila.concepto}`.slice(0, 300);
  return { tipo: 'POR_CONFIRMAR', concepto, importe, id_declaracion, id_cita: id_cita ?? undefined };
}
