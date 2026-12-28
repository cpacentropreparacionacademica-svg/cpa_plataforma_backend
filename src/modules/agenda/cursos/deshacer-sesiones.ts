import { conflicto } from '../agenda.errores';
import { aMinutos } from '../dominio/fechas';
import type { Turno } from '../servicios/motor-agenda.service';
import type { OcupacionService } from '../servicios/ocupacion.service';
import type { Db } from '../servicios/sesion-agenda.service';
import { VIVA } from './sesiones.repository';

/** Cómo estaba un curso y las clases que se le cancelaron. `version`: en la que quedó cada uno al terminar. */
export interface CursoAntes {
  id: string;
  version: number;
  /** En la que estaba antes de cancelar. Falta en lo que se anotó con una versión anterior de la API. */
  previa?: number;
  fin: string | null;
  tras: number | null;
  sin: string[];
  sesiones: Array<{ id: string; version: number; estado: string }>;
}

const no = (mensaje: string, datos?: Record<string, unknown>) => conflicto('NO_SE_PUEDE_DESHACER', mensaje, datos);

/** Antes de cancelar. Las versiones se completan después, con `conVersion`. */
export async function fotoDeCursos(db: Db, idsSesion: string[]): Promise<CursoAntes[]> {
  return db.query(
    `SELECT cv.id_curso_version::text AS id, COALESCE(cv.version_registro, 1) AS version, cv.fecha_fin::text AS fin, cv.termina_tras AS tras,
            cv.sin_clases::text[] AS sin,
            json_agg(json_build_object('id', cc.id_clase_curso::text, 'version', cc.version_registro, 'estado', cc.estado) ORDER BY cc.id_clase_curso) AS sesiones
       FROM servicios_educativos.clase_curso cc JOIN servicios_educativos.curso_version cv USING (id_curso_version)
      WHERE cc.id_clase_curso = ANY ($1::bigint[]) GROUP BY cv.id_curso_version ORDER BY cv.id_curso_version`,
    [idsSesion],
  ) as Promise<CursoAntes[]>;
}

export async function conVersion(db: Db, cursos: CursoAntes[]): Promise<CursoAntes[]> {
  const ahora = await fotoDeCursos(
    db,
    cursos.flatMap(({ sesiones }) => sesiones.map(({ id }) => id)),
  );
  return cursos.map((curso, i) => ({
    ...curso,
    previa: curso.version,
    version: ahora[i].version,
    sesiones: curso.sesiones.map((una, j) => ({ ...una, version: ahora[i].sesiones[j].version })),
  }));
}

/** Un curso que se deshizo hasta quedar igual que en la versión `de`; ahora está en la `a`. */
export interface CursoVuelto {
  id: string;
  de: number;
  a: number;
}

/**
 * En qué versión tiene que estar cada curso para seguir como lo dejó la operación. Si después se canceló algo más y
 * también se deshizo, está igual, pero con otra versión.
 */
async function comoLosDejo(db: Db, idOperacion: string, cursos: CursoAntes[]): Promise<CursoAntes[]> {
  const vueltas = (await db.query(
    `SELECT v.id, v.de, v.a FROM servicios_educativos.cita_operacion o
      CROSS JOIN LATERAL jsonb_to_recordset(o.antes->'vueltos') AS v(id text, de int, a int)
      WHERE o.id_operacion > $1 AND o.tipo = 'DESHACER' AND o.antes ? 'vueltos' AND v.id = ANY ($2::text[]) ORDER BY o.id_operacion`,
    [idOperacion, cursos.map(({ id }) => id)],
  )) as CursoVuelto[];
  return cursos.map((curso) => ({
    ...curso,
    version: vueltas.reduce(
      (version, { id, de, a }) => (id === curso.id && de === version ? a : version),
      curso.version,
    ),
  }));
}

/** Las clases canceladas vuelven, con la repetición que tenía su curso, si nadie tocó nada después. */
export async function revivirSesiones(
  { manager, sesion, ahora }: Turno,
  ocupacion: OcupacionService,
  idOperacion: string,
  anotados: CursoAntes[],
): Promise<CursoVuelto[]> {
  const ids = anotados.flatMap(({ sesiones }) => sesiones.map(({ id }) => id));
  if (!ids.length) return [];
  await manager.query(
    `SELECT 1 FROM servicios_educativos.curso_version WHERE id_curso_version = ANY ($1::bigint[]) ORDER BY id_curso_version FOR UPDATE`,
    [anotados.map(({ id }) => id)],
  );
  const cursos = await comoLosDejo(manager, idOperacion, anotados);
  const actuales = await fotoDeCursos(manager, ids);
  const igual = (a: CursoAntes, b: CursoAntes | undefined) =>
    a.version === b?.version &&
    a.sesiones.every(({ id, version }) => b.sesiones.some((otra) => otra.id === id && otra.version === version));
  if (
    !cursos.every((curso) =>
      igual(
        curso,
        actuales.find(({ id }) => id === curso.id),
      ),
    )
  ) {
    throw no('No se puede deshacer: alguien cambió uno de los cursos después.');
  }
  await exigirLibres({ manager, sesion, ahora } as Turno, ocupacion, ids);
  for (const { id, fin, tras, sin, sesiones } of cursos) {
    await manager.query(
      `UPDATE servicios_educativos.clase_curso cc SET estado = x.estado, motivo_cancelacion = NULL, id_usuario_modificacion = $2
         FROM jsonb_to_recordset($1::jsonb) AS x(id bigint, estado text) WHERE cc.id_clase_curso = x.id`,
      [JSON.stringify(sesiones), sesion.idPersona],
    );
    await manager.query(
      `UPDATE servicios_educativos.curso_version SET fecha_fin = $2, termina_tras = $3, sin_clases = $4::date[], id_usuario_modificacion = $5
        WHERE id_curso_version = $1`,
      [id, fin, tras, sin, sesion.idPersona],
    );
  }
  const quedaron = await fotoDeCursos(manager, ids);
  return cursos.flatMap(({ id, previa }) => {
    const queda = quedaron.find((curso) => curso.id === id);
    return previa === undefined || !queda ? [] : [{ id, de: previa, a: queda.version }];
  });
}

async function exigirLibres({ manager, sesion, ahora }: Turno, ocupacion: OcupacionService, ids: string[]) {
  const filas = (await manager.query(
    `SELECT cc.fecha::text, to_char(cc.hora_inicio_real, 'HH24:MI') AS desde, to_char(cc.hora_fin_real, 'HH24:MI') AS hasta,
            COALESCE(cc.id_tutor, 0)::text AS tutor, CASE WHEN cc.modalidad = 'Online' THEN '0' ELSE COALESCE(cc.id_aula, 0)::text END AS aula,
            EXISTS (SELECT 1 FROM servicios_educativos.clase_curso o
                     WHERE o.id_curso_version = cc.id_curso_version AND o.id_clase_curso <> cc.id_clase_curso AND ${VIVA('o')}
                       AND o.estado_registro IS NOT FALSE AND o.fecha = cc.fecha
                       AND o.hora_inicio_real < cc.hora_fin_real AND o.hora_fin_real > cc.hora_inicio_real) AS repetida
       FROM servicios_educativos.clase_curso cc WHERE cc.id_clase_curso = ANY ($1::bigint[])`,
    [ids],
  )) as Array<{ fecha: string; desde: string; hasta: string; tutor: string; aula: string; repetida: boolean }>;
  if (filas.some(({ repetida }) => repetida))
    throw no('No se puede deshacer: el curso ya tiene otra clase a esa hora.');
  const planes = filas.map(({ fecha, desde, hasta, tutor, aula }) => ({
    ...{ fecha, inicio: aMinutos(desde), fin: aMinutos(hasta) },
    ...{ idTutor: tutor, idAula: aula, idMateria: '0', alumnos: [] },
  }));
  const contexto = { ahora, permitePasado: true, ignorar: [], ignorarCursos: ids, cierre: '24:00' };
  const { choques } = await ocupacion.revisar(manager, sesion, planes, contexto);
  if (choques.length) throw no('No se puede deshacer: ese horario ya se ocupó.', { choques });
}
