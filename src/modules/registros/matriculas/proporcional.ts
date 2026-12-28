import { HttpStatus } from '@nestjs/common';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import type { Db } from '../../cobros/cobros.comun';
import type { Cuerpo } from '../dominio/cuerpo';
import { contarClases, fijarPropuesta, leerIngreso } from './ingreso';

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
 * sí: el alumno pagó por ellas y no las tuvo.
 */
function parteDe(clases: number, de: number, entero: string | null, cortado: boolean): Proporcional | null {
  if (!aCentavos(entero) || !de || clases === de || (!clases && !cortado)) return null;
  const propuesto = aImporte(Math.round((aCentavos(entero) * clases) / de));
  return { clases, de, precio_del_curso: entero as string, propuesto };
}

/** Para quien todavía no está matriculado: si entra ahora. */
export async function proporcionalSiEntra(db: Db, idCurso: string): Promise<Proporcional | null> {
  const [curso] = (await db.query(
    `SELECT COALESCE(cv.precio_version, pe.precio_base)::numeric(12,2)::text AS precio FROM servicios_educativos.curso_version cv
       JOIN servicios_educativos.producto_educativo pe USING (id_producto_educativo) WHERE cv.id_curso_version = $1`,
    [idCurso],
  )) as Array<{ precio: string | null }>;
  if (!curso) return null;
  const { vivas, le_tocan: leTocan, cortadas } = await contarClases(db, idCurso);
  return parteDe(leTocan, vivas + cortadas, curso.precio, cortadas > 0);
}

/**
 * Para un matriculado: lo mismo que se le propuso al entrar. Si su curso se canceló a la mitad, de esas clases, las
 * que sí tuvo.
 */
export async function proporcionalDe(
  db: Db,
  idInscripcion: string,
): Promise<{ parte: Proporcional | null; cortado: boolean }> {
  const { id_curso_version: idCurso, ingreso, antes, clases, de, entero } = await leerIngreso(db, idInscripcion);
  const hay = await contarClases(db, idCurso, ingreso);
  const cortado = hay.cortadas > 0;
  const total = hay.vivas + hay.cortadas;
  if (clases === null || de === null) {
    return { parte: parteDe(Math.min(hay.le_tocan + antes, total), total, entero, cortado), cortado };
  }
  if (!cortado) return { parte: parteDe(clases, de, entero, false), cortado };
  const leTocaban = Math.max(clases - hay.sueltas, 0);
  return {
    parte: parteDe(Math.min(hay.le_tocan + antes, leTocaban), Math.max(de - hay.sueltas, 0), entero, true),
    cortado,
  };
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
export async function precioBase(db: Db, cobro: Cuerpo, entero: string, idInscripcion: string): Promise<Base> {
  await fijarPropuesta(db, idInscripcion);
  const { parte } = cobro.si('proporcional') ? await proporcionalDe(db, idInscripcion) : { parte: null };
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
