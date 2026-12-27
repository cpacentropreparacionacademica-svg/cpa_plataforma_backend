import type { Db } from '../servicios/sesion-agenda.service';

/** Lo que queda de lo que cobraron estos asientos, sin lo que ya se pagó en caja y espera el check. */
const SALDO_DE = (
  asientos: string,
) => `(SELECT SUM(p.saldo - contabilidad.fn_apartado_partida(p.id_partida)) FROM contabilidad.partida_abierta p
  WHERE p.entidad_tipo = 'ESTUDIANTE_CXC' AND p.id_estudiante = i.id_estudiante AND p.id_transaccion IN (${asientos}))`;

const VENTAS_ANTERIORES = `SELECT v.id_transaccion FROM contabilidad.transaccion_detalle_venta v
   WHERE v.id_cliente = i.id_estudiante AND v.id_curso_version = i.id_curso_version
     AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = v.id_transaccion)`;

/**
 * Lo que cada alumno debe de este curso. Sin confirmar, lo que se declaró que debe; confirmado, lo que
 * falta de esa venta; matriculado sin cobrar, el precio. Quien no debe, no está.
 */
export async function deudaDelCurso(db: Db, idCurso: string): Promise<Map<string, string>> {
  const filas = (await db.query(
    `SELECT id, debe::numeric(12,2)::text FROM (
       SELECT i.id_estudiante::text AS id,
              CASE WHEN d.estado = 'CONFIRMADA' THEN ${SALDO_DE(
                `SELECT e.id_transaccion FROM contabilidad.declaracion_evento e WHERE e.id_declaracion = d.id_declaracion`,
              )}
                   WHEN d.estado IS NOT NULL THEN a.debe - contabilidad.fn_pagado_en_caja(d.id_declaracion, i.id_estudiante)
                   WHEN i.sin_cobro_en IS NOT NULL THEN 0
                   WHEN EXISTS (${VENTAS_ANTERIORES}) THEN ${SALDO_DE(VENTAS_ANTERIORES)}
                   ELSE COALESCE(i.precio - COALESCE(i.descuento_monto, 0), cv.precio_version, pe.precio_base) END AS debe
         FROM servicios_educativos.inscripcion_curso i
         JOIN servicios_educativos.curso_version cv USING (id_curso_version)
         JOIN servicios_educativos.producto_educativo pe USING (id_producto_educativo)
         LEFT JOIN contabilidad.declaracion_cobro d ON d.id_inscripcion = i.id_inscripcion AND d.estado <> 'RETIRADA'
         LEFT JOIN contabilidad.declaracion_alumno a ON a.id_declaracion = d.id_declaracion AND a.version = d.version
        WHERE i.id_curso_version = $1 AND LOWER(COALESCE(i.estado_registro, 'activo')) = 'activo') x
      WHERE debe > 0`,
    [idCurso],
  )) as Array<{ id: string; debe: string }>;
  return new Map(filas.map(({ id, debe }) => [id, debe]));
}
