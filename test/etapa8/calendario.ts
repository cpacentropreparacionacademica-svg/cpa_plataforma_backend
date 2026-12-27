import type { Response } from 'supertest';
import type { Fila } from '../etapa1/entorno';
import { sumarDias } from '../../src/modules/agenda/dominio/fechas';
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
  /** Lo que pasaría al repetir, sin guardar. */
  previa(curso: string, cuerpo: Fila): Promise<Fila>;
  /** La repetición tal como la da la ficha, lista para reenviar. */
  regla(curso: string): Promise<Fila>;
  /** La pantalla «Clases», que cambia una clase sin saber de repeticiones. */
  pantalla(metodo: 'post' | 'patch', cuerpo: Fila, id?: string): Promise<Response>;
  /** Reenviar la regla de la ficha no cambia nada, y alargar solo agrega después de donde terminaba. */
  estable(curso: string): Promise<void>;
  /** Cuántas clases del curso caen encima de otra. */
  encimadas(curso: string): Promise<number>;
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
         FROM servicios_educativos.clase_curso WHERE id_curso_version = $1 AND estado_registro IS NOT FALSE ORDER BY fecha, hora_inicio_real, id_clase_curso`,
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
  s.previa = async (curso, cuerpo) => {
    const ruta = `agenda/cursos/${curso}/repeticion/revisar`;
    return s.e.ok('post', ruta, { version: await s.version(curso), ...cuerpo }, { usuario: s.coordinacion });
  };
  s.regla = async (curso) => {
    const [{ id }] = await s.clases(curso);
    const { dias, cada_semanas, termina, sin_clases } = (await s.ficha(id)).repeticion;
    return { horario: dias, repeticion: { cada_semanas, termina }, sin_clases };
  };
  s.pantalla = (metodo, cuerpo, id) =>
    s.e.llamar(metodo, `servicios_educativos/clase-curso${id ? `/${id}` : ''}`, cuerpo, { usuario: s.administracion });
  s.estable = async (curso) => {
    const regla = await s.regla(curso);
    const { sin_clases: _sin, ...sinDecirlas } = regla;
    const nada = { creadas: 0, cambiadas: 0, canceladas: 0, fechas: { creadas: [], cambiadas: [], canceladas: [] } };
    expect(await s.previa(curso, regla)).toMatchObject({ ...nada, choques: [] });
    expect(await s.previa(curso, sinDecirlas)).toMatchObject(nada);
    const vivas = (await s.clases(curso)).filter(({ viva }) => viva);
    const { cada_semanas, termina } = regla.repeticion;
    if (!vivas.length) return;
    const ultima = vivas[vivas.length - 1].fecha;
    const [{ fin }] = await s.e.sql(
      `SELECT fecha_fin::text AS fin FROM servicios_educativos.curso_version WHERE id_curso_version = $1`,
      [curso],
    );
    const mas = termina.tras
      ? { tras: termina.tras + 1 }
      : { fecha: sumarDias(termina.fecha > ultima ? termina.fecha : ultima, 35 * cada_semanas) };
    const larga = await s.previa(curso, { ...regla, repeticion: { cada_semanas, termina: mas } });
    expect(larga).toMatchObject({ cambiadas: 0, canceladas: 0 });
    expect(larga.creadas).toBeGreaterThan(0);
    expect(larga.fechas.creadas.filter((fecha: string) => fecha <= fin)).toEqual([]);
  };
  s.encimadas = async (curso) => {
    const vivas = (await s.clases(curso)).filter(({ viva }) => viva);
    const pisa = (a: Fila, b: Fila) => a.fecha === b.fecha && a.desde < b.hasta && a.hasta > b.desde;
    return vivas.filter((una, i) => vivas.slice(0, i).some((otra) => pisa(una, otra))).length;
  };
  return s;
}

/** Exige un 2xx y devuelve lo guardado. */
export const hecho = ({ status, body }: Response): Fila => {
  if (status >= 300) throw new Error(`${status} ${JSON.stringify(body)}`);
  return body.data;
};
export const fallo = ({ status, body }: Response) => [status, body.error?.code, body.error?.field].filter(Boolean);
