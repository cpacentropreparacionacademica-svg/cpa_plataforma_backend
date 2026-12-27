import { HttpStatus } from '@nestjs/common';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { AHORA } from '../../agenda/servicios/citas.lectura';
import type { Db } from '../../cobros/cobros.comun';
import type { Cuerpo } from '../dominio/cuerpo';

/** Lo que le corresponde a un alumno por las clases que le tocan. */
export interface Proporcional {
  /** Clases que le tocan, de las `de` que tenía el curso. */
  clases: number;
  de: number;
  precio_del_curso: string;
  propuesto: string;
}

/**
 * El curso ya empezó cuando entró, o se canceló antes de terminar: qué parte le toca. Es una propuesta; quien cobra
 * decide. Nulo si le tocan todas, si el curso no tiene precio o clases, o si ya no le queda ninguna por dar ni se canceló.
 *
 * Las clases canceladas sueltas no cuentan para nadie. Las que se cancelaron al final, y dejaron al curso sin terminar,
 * sí: el alumno pagó por ellas y no las tuvo. `desde`: el día en que entró; sin él, este momento.
 */
export async function proporcional(db: Db, idCurso: string, desde?: string | null): Promise<Proporcional | null> {
  const [curso] = (await db.query(
    `WITH clases AS (
       SELECT k.fecha + k.hora_fin_real AS fin, k.estado <> 'Cancelada' AS viva
         FROM servicios_educativos.clase_curso k
        WHERE k.id_curso_version = $1 AND k.estado_registro IS NOT FALSE AND k.estado <> 'Reprogramada'),
     final AS (SELECT MAX(fin) FILTER (WHERE viva) AS fin FROM clases)
     SELECT COALESCE(cv.precio_version, pe.precio_base)::numeric(12,2)::text AS precio,
            COUNT(*) FILTER (WHERE c.viva)::int AS vivas,
            COUNT(*) FILTER (WHERE c.viva AND c.fin > COALESCE($2::timestamp, ${AHORA}))::int AS le_tocan,
            COUNT(*) FILTER (WHERE NOT c.viva AND (f.fin IS NULL OR c.fin > f.fin))::int AS cortadas,
            COALESCE(f.fin <= ${AHORA}, true) AS sin_mas
       FROM servicios_educativos.curso_version cv JOIN servicios_educativos.producto_educativo pe USING (id_producto_educativo)
      CROSS JOIN final f LEFT JOIN clases c ON true
      WHERE cv.id_curso_version = $1 GROUP BY cv.id_curso_version, pe.id_producto_educativo, f.fin`,
    [idCurso, desde ?? null],
  )) as Array<{ precio: string | null; vivas: number; le_tocan: number; cortadas: number; sin_mas: boolean }>;
  if (!curso || !aCentavos(curso.precio)) return null;
  // Acortar un curso que sigue no es cancelarlo: vale lo que queda. Cancelado es cuando ya no tiene clases por dar.
  const cortadas = curso.sin_mas ? curso.cortadas : 0;
  const de = curso.vivas + cortadas;
  const clases = curso.le_tocan;
  if (!de || clases === de || (!clases && !cortadas)) return null;
  const propuesto = aImporte(Math.round((aCentavos(curso.precio) * clases) / de));
  return { clases, de, precio_del_curso: curso.precio as string, propuesto };
}

interface Base {
  precio: string;
  /** Sin proporción, no cambia lo que estuviera anotado. */
  parte?: { proporcional_clases: string; proporcional_de: string };
}

/**
 * Desde qué precio se acuerda. Con `cobro.proporcional`, desde lo que le corresponde: cobrar menos es una rebaja, con
 * su autorización de siempre, y cobrar más vale hasta el precio del curso. Sin él, `entero`.
 */
export async function precioBase(
  db: Db,
  cobro: Cuerpo,
  entero: string,
  curso: { id: string; desde?: string },
): Promise<Base> {
  const parte = cobro.si('proporcional') ? await proporcional(db, curso.id, curso.desde) : null;
  if (!parte) return { precio: entero };
  const total = aCentavos(cobro.decimal('total_acordado'));
  if (total > aCentavos(parte.precio_del_curso)) {
    const mensaje = `El total acordado no puede pasar del precio del curso, Bs ${parte.precio_del_curso}.`;
    throw cobro.error('total_acordado', mensaje, 'ACORDADO_MAYOR_AL_PRECIO', HttpStatus.UNPROCESSABLE_ENTITY);
  }
  return {
    precio: aImporte(Math.max(total, aCentavos(parte.propuesto))),
    parte: { proporcional_clases: String(parte.clases), proporcional_de: String(parte.de) },
  };
}
