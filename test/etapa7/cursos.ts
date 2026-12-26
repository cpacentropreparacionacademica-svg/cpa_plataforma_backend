import { randomUUID } from 'crypto';
import type { Response } from 'supertest';
import { unico } from '../etapa1/datos';
import type { Fila } from '../etapa1/entorno';
import { crearCobros, Cobros } from '../etapa4/cobros';
import { crearUsuario } from '../etapa2/personas';

export interface Cursos extends Cobros {
  direccion: number;
  administracion2: number;
  /** Un curso de Bs 400 con clases los martes de marzo de 2027. */
  curso(cambios?: Fila): Promise<string>;
  /** `POST registros/<ruta>`, como coordinación si no se dice otra cosa. */
  reg(ruta: string, cuerpo?: Fila, usuario?: number, clave?: string): Promise<Response>;
  matricular(curso: string, alumno: string, cobro?: Fila, usuario?: number): Promise<Fila>;
  /** La matrícula como la ve administración. */
  ver(id: string, usuario?: number): Promise<Fila>;
  dc(id: string): Promise<Fila>;
  debe(alumno: string): Promise<string>;
}

export async function crearCursos(nombre: string): Promise<Cursos> {
  const s = (await crearCobros(nombre)) as Cursos;
  s.direccion = await crearUsuario(s.e, ['DIRECCION']);
  s.administracion2 = await crearUsuario(s.e, ['ADMINISTRACION']);
  s.reg = (ruta, cuerpo = {}, usuario = s.coordinacion, clave = randomUUID()) =>
    s.e.llamar('post', `registros/${ruta}`, cuerpo, { usuario, clave });
  s.curso = async (cambios = {}) => {
    const { status, body } = await s.reg(
      'curso',
      {
        ...{ curso: { nombre: unico('Curso'), cupo: 5 }, precio: '400', id_tutor: s.tutorAna },
        ...{ fecha_inicio: '2027-03-01', fecha_fin: '2027-03-31' },
        ...{ horario: [{ dia: 'martes', desde: '08:00', hasta: '10:00' }], ...cambios },
      },
      s.administracion,
    );
    if (status !== 201) throw new Error(`curso: ${status} ${JSON.stringify(body)}`);
    return body.data.id_curso_version;
  };
  s.matricular = async (curso, alumno, cobro = { efectivo: '400' }, usuario) => {
    const { status, body } = await s.reg(
      'matricula',
      { id_curso_version: curso, id_estudiante: alumno, cobro },
      usuario,
    );
    if (status !== 201) throw new Error(`matricula: ${status} ${JSON.stringify(body)}`);
    return body.data;
  };
  s.ver = (id, usuario = s.administracion) => s.e.ok('get', `registros/matriculas/${id}`, undefined, { usuario });
  s.dc = async (id) => s.leer(`declaraciones/${(await s.ver(id)).cobro.id}`);
  s.debe = async (alumno) =>
    (
      await s.e.sql(
        `SELECT COALESCE(SUM(saldo), 0)::numeric(12,2)::text AS saldo FROM contabilidad.partida_abierta
          WHERE entidad_tipo = 'ESTUDIANTE_CXC' AND id_estudiante = $1`,
        [alumno],
      )
    )[0].saldo;
  return s;
}
