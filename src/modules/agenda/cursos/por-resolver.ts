import { proporcional } from '../../registros/matriculas/proporcional';
import { aCentavos, aImporte } from '../dominio/dinero';
import type { Db } from '../servicios/sesion-agenda.service';
import { deudaDelCurso } from './deuda-del-curso';
import { VIVA } from './sesiones.repository';
import { AHORA } from '../servicios/citas.lectura';

export interface MatriculaPorResolver {
  id_inscripcion: string;
  id_curso_version: string;
  grupo: string;
  estudiante: string;
  pagado: string;
  debe: string;
  /** De cuántas clases tuvo, y lo que le corresponde pagar por ellas. */
  clases: number;
  de: number;
  corresponde: string;
}

/**
 * Los cursos que se quedaron sin clases por dar al cancelarlas: quién sigue matriculado, lo que pagó y lo que
 * debe, para que alguien lo resuelva. Aquí no se devuelve ni se rebaja nada.
 */
export async function matriculasPorResolver(db: Db, idsCurso: string[]): Promise<MatriculaPorResolver[]> {
  const cursos = (await db.query(
    `SELECT cv.id_curso_version::text AS id, cv.nombre_version AS grupo FROM servicios_educativos.curso_version cv
      WHERE cv.id_curso_version = ANY ($1::bigint[]) AND NOT EXISTS (
        SELECT 1 FROM servicios_educativos.clase_curso k WHERE k.id_curso_version = cv.id_curso_version AND k.estado_registro IS NOT FALSE
           AND ${VIVA('k')} AND k.fecha + k.hora_fin_real > ${AHORA})
      ORDER BY cv.id_curso_version`,
    [idsCurso],
  )) as Array<{ id: string; grupo: string }>;
  const todas: MatriculaPorResolver[] = [];
  for (const { id, grupo } of cursos) {
    const deudas = await deudaDelCurso(db, id);
    const filas = (await db.query(
      `SELECT i.id_inscripcion::text AS id_inscripcion, i.id_estudiante::text AS alumno, i.fecha_inscripcion::text AS desde,
              CONCAT_WS(' ', p.nombres, p.apellidos) AS estudiante,
              -- Lo acordado al cobrarle, haya pagado o quedado debiendo.
              COALESCE(a.precio - a.descuento - a.por_autorizar, (
                SELECT SUM(v.monto_total) FROM contabilidad.transaccion_detalle_venta v
                 WHERE v.id_cliente = i.id_estudiante AND v.id_curso_version = i.id_curso_version
                   AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = v.id_transaccion)))::numeric(12,2)::text AS cobrado,
              COALESCE(i.precio, cv.precio_version, pe.precio_base, 0)::numeric(12,2)::text AS precio
         FROM servicios_educativos.inscripcion_curso i JOIN persona.persona p ON p.id_persona = i.id_estudiante
         JOIN servicios_educativos.curso_version cv USING (id_curso_version)
         JOIN servicios_educativos.producto_educativo pe USING (id_producto_educativo)
         LEFT JOIN contabilidad.declaracion_cobro d ON d.id_inscripcion = i.id_inscripcion AND d.estado <> 'RETIRADA'
         LEFT JOIN contabilidad.declaracion_alumno a ON a.id_declaracion = d.id_declaracion AND a.version = d.version
        WHERE i.id_curso_version = $1 AND i.estado = 'ACTIVA' AND LOWER(COALESCE(i.estado_registro, 'activo')) = 'activo'
        ORDER BY estudiante, i.id_inscripcion`,
      [id],
    )) as Array<
      Record<'id_inscripcion' | 'alumno' | 'desde' | 'estudiante' | 'precio', string> & { cobrado: string | null }
    >;
    for (const { id_inscripcion, alumno, desde, estudiante, precio, cobrado } of filas) {
      const parte = await proporcional(db, id, desde);
      // Sin clases canceladas al final ya las tuvo todas: no hay nada que resolver con él.
      if (!parte) continue;
      const debe = deudas.get(alumno) ?? '0.00';
      const pagado = cobrado === null ? 0 : Math.max(aCentavos(cobrado) - aCentavos(debe), 0);
      // Su rebaja se conserva en la misma proporción.
      const [propuesto, entero] = [aCentavos(parte.propuesto), aCentavos(precio)];
      const suyo = cobrado === null ? entero : Math.min(aCentavos(cobrado), entero);
      const corresponde = entero ? Math.round((propuesto * suyo) / entero) : 0;
      todas.push({
        ...{ id_inscripcion, id_curso_version: id, grupo, estudiante, pagado: aImporte(pagado), debe },
        ...{ clases: parte.clases, de: parte.de, corresponde: aImporte(corresponde) },
      });
    }
  }
  return todas;
}
