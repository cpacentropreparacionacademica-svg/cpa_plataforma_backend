import { HttpStatus } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import type { MarcaAsistenciaDto } from './dto';

type Db = Pick<EntityManager, 'query'>;

export interface AlumnoDeClase {
  id_estudiante: string;
  nombre: string;
  estado_asistencia: string | null;
  observaciones: string | null;
  hora_marcacion: string | null;
}

const INSCRITOS = (clase: string) => `
  SELECT i.id_estudiante FROM servicios_educativos.inscripcion_curso i
   WHERE i.id_curso_version = ${clase}.id_curso_version AND i.estado = 'ACTIVA'
     AND LOWER(COALESCE(i.estado_registro, 'activo')) = 'activo'`;

/** Inscritos activos que ya estaban en el grupo ese día, más quienes ya tenían asistencia tomada. */
export const ALUMNOS_DE_LA_CLASE = (clase: string) => `${INSCRITOS(clase)}
     AND COALESCE(i.grupo_desde, i.fecha_inscripcion) <= ${clase}.fecha
  UNION
  SELECT x.id_estudiante FROM servicios_educativos.asistencia_clase_curso x
   WHERE x.id_clase_curso = ${clase}.id_clase_curso AND x.estado_registro IS NOT FALSE`;

export const VINO = `('Asistió', 'Tardanza', 'En línea')`;
export const NO_VINO = `('Falta', 'Justificado')`;

export function listaDeAsistencia(db: Db, idClaseCurso: string): Promise<AlumnoDeClase[]> {
  return db.query(
    `SELECT p.id_persona AS id_estudiante, CONCAT_WS(' ', p.nombres, p.apellidos) AS nombre,
            a.estado_asistencia, a.observaciones, to_char(a.hora_marcacion, 'YYYY-MM-DD"T"HH24:MI:SS') AS hora_marcacion
       FROM servicios_educativos.clase_curso cc
       JOIN persona.persona p ON p.id_persona IN (${ALUMNOS_DE_LA_CLASE('cc')})
       LEFT JOIN servicios_educativos.asistencia_clase_curso a
         ON a.id_clase_curso = cc.id_clase_curso AND a.id_estudiante = p.id_persona AND a.estado_registro IS NOT FALSE
      WHERE cc.id_clase_curso = $1
      ORDER BY 2, 1`,
    [idClaseCurso],
  );
}

/** Si otra persona marcó algo después de que se abrió la lista, no se guarda nada y vuelve la lista de ahora. */
function exigirLaQueVeia(lista: AlumnoDeClase[], marcas: MarcaAsistenciaDto[]) {
  const actual = new Map(lista.map((fila) => [Number(fila.id_estudiante), fila.estado_asistencia]));
  const cambio = marcas.some(({ id_estudiante, estado_asistencia, antes }) => {
    const ahora = actual.get(id_estudiante) ?? null;
    return antes !== undefined && ahora !== antes && ahora !== estado_asistencia;
  });
  if (!cambio) return;
  const alumnos = lista.map(({ id_estudiante, nombre, estado_asistencia, observaciones }) => ({
    ...{ id_estudiante: String(id_estudiante), nombre, estado_asistencia, observaciones },
  }));
  throw new ErrorNegocio(HttpStatus.CONFLICT, 'Otra persona marcó la asistencia. Revisa la lista.', {
    ...{ code: 'ASISTENCIA_CAMBIO', field: 'asistencias', datos: { alumnos } },
  });
}

/** Guarda solo lo que alguien marcó. Quien llama ya bloqueó la clase y comprobó que se puede anotar. */
export async function guardarAsistencia(db: Db, idClaseCurso: string, marcas: MarcaAsistenciaDto[], idPersona: string) {
  const lista = await listaDeAsistencia(db, idClaseCurso);
  // Quien se inscribió después puede haber venido de prueba: no se le pide, pero se le puede anotar.
  const despues = (await db.query(
    `SELECT x.id_estudiante FROM servicios_educativos.clase_curso cc JOIN LATERAL (${INSCRITOS('cc')}) x ON true WHERE cc.id_clase_curso = $1`,
    [idClaseCurso],
  )) as Array<{ id_estudiante: string }>;
  const inscritos = new Set([...lista, ...despues].map((fila) => Number(fila.id_estudiante)));
  marcas.forEach((marca, index) => {
    if (inscritos.has(marca.id_estudiante)) return;
    throw new ErrorNegocio(HttpStatus.NOT_FOUND, 'El estudiante no está inscrito en este curso.', {
      code: 'NO_ENCONTRADO',
      field: 'id_estudiante',
      index,
    });
  });
  exigirLaQueVeia(lista, marcas);
  const guardado = new Map(lista.map((fila) => [Number(fila.id_estudiante), fila.estado_asistencia]));
  for (const marca of marcas) {
    const { id_estudiante, estado_asistencia, antes } = marca;
    // Otra persona ya marcó lo mismo: su nota y su hora se quedan.
    if (antes !== undefined && antes !== estado_asistencia && guardado.get(id_estudiante) === estado_asistencia)
      continue;
    await db.query(
      `INSERT INTO servicios_educativos.asistencia_clase_curso AS a
         (id_clase_curso, id_estudiante, estado_asistencia, hora_marcacion, observaciones, estado_registro, id_usuario)
       VALUES ($1, $2, $3, LOCALTIMESTAMP(0), $4, true, $5)
       ON CONFLICT (id_clase_curso, id_estudiante) DO UPDATE
         SET estado_asistencia = EXCLUDED.estado_asistencia, observaciones = COALESCE(EXCLUDED.observaciones, a.observaciones),
             hora_marcacion = EXCLUDED.hora_marcacion, estado_registro = true, id_usuario_modificacion = $5`,
      [idClaseCurso, marca.id_estudiante, marca.estado_asistencia, marca.observaciones ?? null, idPersona],
    );
  }
}
