import { AHORA } from '../../agenda/servicios/citas.lectura';
import type { Db } from '../../cobros/cobros.comun';

const INGRESO = 'servicios_educativos.inscripcion_ingreso';

export interface Clases {
  vivas: number;
  /** Las que terminan después de que entró. */
  le_tocan: number;
  /** De esas, las que ya terminaron. */
  tuvo: number;
  /** Canceladas al final, que dejaron al curso sin terminar. */
  cortadas: number;
  /** Canceladas sueltas después de que entró. */
  sueltas: number;
}

/** Las clases de un curso para quien entró en `ingreso`; sin él, para quien entra ahora. */
export async function contarClases(db: Db, idCurso: string, ingreso: string | null = null): Promise<Clases> {
  const [{ sin_mas, ...clases }] = (await db.query(
    `WITH clases AS (
       SELECT k.fecha + k.hora_fin_real AS fin, k.estado <> 'Cancelada' AS viva, h.ahora, COALESCE($2::timestamp, h.ahora) AS desde
         FROM servicios_educativos.clase_curso k CROSS JOIN (SELECT ${AHORA} AS ahora) h
        WHERE k.id_curso_version = $1 AND k.estado_registro IS NOT FALSE AND k.estado <> 'Reprogramada'),
     final AS (SELECT MAX(fin) FILTER (WHERE viva) AS fin FROM clases)
     SELECT COUNT(*) FILTER (WHERE c.viva)::int AS vivas,
            COUNT(*) FILTER (WHERE c.viva AND c.fin > c.desde)::int AS le_tocan,
            COUNT(*) FILTER (WHERE c.viva AND c.fin > c.desde AND c.fin <= c.ahora)::int AS tuvo,
            COUNT(*) FILTER (WHERE NOT c.viva AND (f.fin IS NULL OR c.fin > f.fin))::int AS cortadas,
            COUNT(*) FILTER (WHERE NOT c.viva AND c.fin <= f.fin AND c.fin > c.desde)::int AS sueltas,
            COALESCE(bool_and(NOT c.viva OR c.fin <= c.ahora), true) AS sin_mas
       FROM clases c CROSS JOIN final f`,
    [idCurso, ingreso],
  )) as Array<Clases & { sin_mas: boolean }>;
  // Acortar un curso que sigue no es cancelarlo: vale lo que queda. Cancelado es cuando ya no tiene clases por dar.
  return { ...clases, cortadas: sin_mas ? clases.cortadas : 0 };
}

export interface Ingreso {
  id_curso_version: string;
  /** Hora de pared. Sin saber la hora, el inicio del día: la clase de ese día le toca. */
  ingreso: string;
  antes: number;
  /** Lo que le tocaba al matricularse. Nulo en las matrículas de antes que nadie volvió a cobrar. */
  clases: number | null;
  de: number | null;
  /** El precio entero con que se le cobró; si aún no se le cobró, el de hoy. */
  entero: string | null;
}

export async function leerIngreso(db: Db, idInscripcion: string): Promise<Ingreso> {
  const [fila] = (await db.query(
    `SELECT i.id_curso_version::text, COALESCE(g.ingreso, i.fecha_inscripcion::timestamp)::text AS ingreso,
            COALESCE(g.clases_antes, 0) AS antes, g.clases, g.de,
            CASE WHEN i.precio IS NULL THEN COALESCE(cv.precio_version, pe.precio_base)
                 ELSE COALESCE(g.precio_del_curso, CASE WHEN i.proporcional_de IS NULL THEN i.precio END, cv.precio_version, pe.precio_base)
             END::numeric(12,2)::text AS entero
       FROM servicios_educativos.inscripcion_curso i JOIN servicios_educativos.curso_version cv USING (id_curso_version)
       JOIN servicios_educativos.producto_educativo pe USING (id_producto_educativo)
       LEFT JOIN ${INGRESO} g ON g.id_inscripcion = i.id_inscripcion AND g.fecha = i.fecha_inscripcion
      WHERE i.id_inscripcion = $1`,
    [idInscripcion],
  )) as Ingreso[];
  return fila;
}

/**
 * Deja fijo cuántas clases le tocaban y el precio de entonces: desde aquí, mover las clases o cambiar el precio del
 * curso no cambia lo suyo. En un curso ya cancelado no se fija: eso no es lo que se le propuso al entrar.
 */
export async function fijarPropuesta(db: Db, idInscripcion: string): Promise<void> {
  const { id_curso_version: idCurso, ingreso, antes, de, entero } = await leerIngreso(db, idInscripcion);
  if (de !== null) {
    await db.query(
      `UPDATE ${INGRESO} SET precio_del_curso = $2 WHERE id_inscripcion = $1 AND precio_del_curso IS DISTINCT FROM $2`,
      [idInscripcion, entero],
    );
    return;
  }
  const { vivas, le_tocan: leTocan, cortadas } = await contarClases(db, idCurso, ingreso);
  if (!vivas || cortadas) return;
  await db.query(
    `INSERT INTO ${INGRESO} AS g (id_inscripcion, fecha, ingreso, clases_antes, clases, de, precio_del_curso)
     SELECT id_inscripcion, fecha_inscripcion, $2, $3, $4, $5, $6 FROM servicios_educativos.inscripcion_curso WHERE id_inscripcion = $1
     ON CONFLICT (id_inscripcion) DO UPDATE SET fecha = EXCLUDED.fecha, ingreso = EXCLUDED.ingreso, clases_antes = EXCLUDED.clases_antes,
       clases = EXCLUDED.clases, de = EXCLUDED.de, precio_del_curso = EXCLUDED.precio_del_curso`,
    [idInscripcion, ingreso, antes, Math.min(leTocan + antes, vivas), vivas, entero],
  );
}

/** Entra ahora, por primera vez o después de anularse. Lo que le toca se fija al acordar su precio. */
export async function entrar(db: Db, idInscripcion: string): Promise<void> {
  await db.query(
    `INSERT INTO ${INGRESO} (id_inscripcion, fecha, ingreso)
     SELECT id_inscripcion, fecha_inscripcion, ${AHORA} FROM servicios_educativos.inscripcion_curso WHERE id_inscripcion = $1
     ON CONFLICT (id_inscripcion) DO UPDATE SET fecha = EXCLUDED.fecha, ingreso = EXCLUDED.ingreso, clases_antes = 0,
       clases = NULL, de = NULL, precio_del_curso = NULL`,
    [idInscripcion],
  );
}

/** El de su inscripción anterior en ese mismo grupo, si la hubo. */
export async function ingresoAnterior(db: Db, idCurso: string, idEstudiante: string): Promise<Ingreso | null> {
  const [previa] = (await db.query(
    `SELECT id_inscripcion::text AS id FROM servicios_educativos.inscripcion_curso WHERE id_curso_version = $1 AND id_estudiante = $2`,
    [idCurso, idEstudiante],
  )) as Array<{ id: string }>;
  return previa ? leerIngreso(db, previa.id) : null;
}

/** Vuelve con el cobro que ya tenía: también con su ingreso, aunque la inscripción lleve la fecha de hoy. */
export async function volver(db: Db, idInscripcion: string, antes: Ingreso): Promise<void> {
  await db.query(
    `INSERT INTO ${INGRESO} (id_inscripcion, fecha, ingreso, clases_antes)
     SELECT id_inscripcion, fecha_inscripcion, $2, $3 FROM servicios_educativos.inscripcion_curso WHERE id_inscripcion = $1
     ON CONFLICT (id_inscripcion) DO UPDATE SET fecha = EXCLUDED.fecha, ingreso = EXCLUDED.ingreso`,
    [idInscripcion, antes.ingreso, antes.antes],
  );
}

/** Antes de pasar a otro grupo: conserva lo propuesto y las clases que ya tuvo; las del grupo nuevo cuentan desde ahora. */
export async function salirDelGrupo(db: Db, idInscripcion: string): Promise<void> {
  await fijarPropuesta(db, idInscripcion);
  const { id_curso_version: idCurso, ingreso, antes } = await leerIngreso(db, idInscripcion);
  const { tuvo } = await contarClases(db, idCurso, ingreso);
  await db.query(
    `INSERT INTO ${INGRESO} (id_inscripcion, fecha, ingreso, clases_antes)
     SELECT id_inscripcion, fecha_inscripcion, ${AHORA}, $2 FROM servicios_educativos.inscripcion_curso WHERE id_inscripcion = $1
     ON CONFLICT (id_inscripcion) DO UPDATE SET fecha = EXCLUDED.fecha, ingreso = EXCLUDED.ingreso, clases_antes = EXCLUDED.clases_antes`,
    [idInscripcion, antes + tuvo],
  );
}
