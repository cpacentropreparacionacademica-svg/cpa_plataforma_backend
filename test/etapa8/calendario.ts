import type { Response } from 'supertest';
import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { crearCursos, Cursos } from '../etapa7/cursos';

export interface Calendario extends Cursos {
  /** Las clases vivas o canceladas de un curso, en orden. */
  clases(curso: string): Promise<Fila[]>;
  fechas(curso: string): Promise<string[]>;
  ficha(id: string, usuario?: number): Promise<Fila>;
  mover(id: string, cuerpo: Fila, usuario?: number, envio?: string): Promise<Response>;
  cancelar(id: string, cuerpo?: Fila, usuario?: number, envio?: string): Promise<Response>;
  repetir(curso: string, cuerpo: Fila, usuario?: number, envio?: string): Promise<Response>;
  /** La versión del curso que pide la repetición. */
  version(curso: string): Promise<number>;
}

const VIVAS = `estado NOT IN ('Cancelada', 'Reprogramada')`;

export async function crearCalendario(nombre: string): Promise<Calendario> {
  const s = (await crearCursos(nombre)) as Calendario;
  const enviar = (ruta: string, cuerpo: Fila, usuario = s.coordinacion, envio = clave()) =>
    s.e.llamar('post', `agenda/cursos/${ruta}`, cuerpo, { usuario, clave: envio });
  s.clases = (curso) =>
    s.e.sql(
      `SELECT id_clase_curso::text AS id, fecha::text, to_char(hora_inicio_real, 'HH24:MI') AS desde, to_char(hora_fin_real, 'HH24:MI') AS hasta,
              estado, id_tutor::text, id_aula::text, modalidad, fecha_regla::text, version_registro AS version, ${VIVAS} AS viva
         FROM servicios_educativos.clase_curso WHERE id_curso_version = $1 ORDER BY fecha, hora_inicio_real, id_clase_curso`,
      [curso],
    );
  s.fechas = async (curso) => (await s.clases(curso)).filter(({ viva }) => viva).map(({ fecha }) => fecha);
  s.ficha = (id, usuario = s.coordinacion) => s.e.ok('get', `agenda/cursos/sesiones/${id}`, undefined, { usuario });
  const conVersion = async (id: string, cuerpo: Fila) => ({ version: (await s.ficha(id)).version, ...cuerpo });
  s.mover = async (id, cuerpo, usuario, envio) =>
    enviar(`sesiones/${id}/cambiar`, await conVersion(id, cuerpo), usuario, envio);
  s.cancelar = async (id, cuerpo = {}, usuario, envio) =>
    enviar(
      `sesiones/${id}/cancelar`,
      await conVersion(id, { alcance: 'ESTA', motivo: 'No habrá clase', ...cuerpo }),
      usuario,
      envio,
    );
  s.version = async (curso) =>
    (
      await s.e.sql(
        `SELECT version_registro AS v FROM servicios_educativos.curso_version WHERE id_curso_version = $1`,
        [curso],
      )
    )[0].v;
  s.repetir = async (curso, cuerpo, usuario, envio) =>
    enviar(`${curso}/repeticion`, { version: await s.version(curso), ...cuerpo }, usuario, envio);
  return s;
}

/** Exige un 2xx y devuelve lo guardado. */
export const hecho = ({ status, body }: Response): Fila => {
  if (status >= 300) throw new Error(`${status} ${JSON.stringify(body)}`);
  return body.data;
};
export const fallo = ({ status, body }: Response) => [status, body.error?.code, body.error?.field].filter(Boolean);
