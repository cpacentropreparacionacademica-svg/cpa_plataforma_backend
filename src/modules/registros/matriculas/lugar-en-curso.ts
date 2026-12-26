import { HttpStatus } from '@nestjs/common';
import { Cuerpo } from '../dominio/cuerpo';
import { activo, Fila, Tarea } from '../registro.service';

const { CONFLICT, UNPROCESSABLE_ENTITY } = HttpStatus;

/** El curso queda bloqueado: dos matrículas a la vez no pueden tomar el mismo último lugar. */
export async function cursoAbierto({ manager }: Tarea, cuerpo: Cuerpo, idCurso: string, hoy: string): Promise<Fila> {
  const [curso] = (await manager.query(
    `SELECT pe.nombre, cv.nombre_version, cv.fecha_fin, pe.lim_sup_estudiantes AS cupo,
            COALESCE(cv.precio_version, pe.precio_base) AS precio
       FROM servicios_educativos.curso_version cv JOIN servicios_educativos.producto_educativo pe USING (id_producto_educativo)
      WHERE cv.id_curso_version = $1 AND COALESCE(cv.estado_registro, true) AND COALESCE(pe.estado_registro, true)
        FOR UPDATE OF cv`,
    [idCurso],
  )) as Fila[];
  const rechazo = (mensaje: string, codigo: string) =>
    cuerpo.error('id_curso_version', mensaje, codigo, UNPROCESSABLE_ENTITY);
  if (!curso) throw rechazo('El curso elegido ya no está disponible.', 'REFERENCIA_INEXISTENTE');
  if (curso.fecha_fin && String(curso.fecha_fin) < hoy) throw rechazo('Este curso ya terminó.', 'CURSO_TERMINADO');
  return curso;
}

export async function nombreDelEstudiante({ manager }: Tarea, cuerpo: Cuerpo, id: string): Promise<string> {
  const [alumno] = (await manager.query(
    `SELECT CONCAT_WS(' ', p.nombres, p.apellidos) AS nombre FROM persona.persona_estudiante e JOIN persona.persona p USING (id_persona)
      WHERE e.id_persona = $1 AND ${activo('e')}`,
    [id],
  )) as Fila[];
  if (alumno) return String(alumno.nombre);
  const mensaje = 'El estudiante elegido no existe o está inactivo.';
  throw cuerpo.error('id_estudiante', mensaje, 'REFERENCIA_INEXISTENTE', UNPROCESSABLE_ENTITY);
}

export async function lugar(
  { manager }: Tarea,
  cuerpo: Cuerpo,
  {
    idCurso,
    idEstudiante,
    estudiante,
    cupo,
  }: { idCurso: string; idEstudiante: string; estudiante: string; cupo: number },
): Promise<number> {
  const [{ inscritos, ya }] = (await manager.query(
    `SELECT count(*)::int AS inscritos, COALESCE(bool_or(id_estudiante = $2), false) AS ya
       FROM servicios_educativos.inscripcion_curso
      WHERE id_curso_version = $1 AND estado = 'ACTIVA' AND LOWER(COALESCE(estado_registro, 'activo')) = 'activo'`,
    [idCurso, idEstudiante],
  )) as Array<{ inscritos: number; ya: boolean }>;
  if (ya) throw cuerpo.error('id_estudiante', `${estudiante} ya está en este curso.`, 'YA_EXISTE', CONFLICT);
  if (inscritos < cupo) return inscritos;
  const mensaje = `El curso está lleno: sus ${cupo} lugares están ocupados.`;
  throw cuerpo.error('id_curso_version', mensaje, 'SIN_CUPO', CONFLICT);
}
