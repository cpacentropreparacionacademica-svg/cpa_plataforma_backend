import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { EstadoCita } from '../dominio/tipos';
import type { Db, SesionAgenda } from './sesion-agenda.service';

export interface AlumnoFila {
  id_estudiante: string;
  estado: 'PROGRAMADO' | 'ASISTIO' | 'FALTO' | 'RETIRADO';
  id_tarifa_clase: string | null;
  precio_hora: string;
  precio: string;
  precio_si_falta: string;
  cargo: string | null;
  descuento_monto: string | null;
  descuento_motivo: string | null;
  descuento_por: string | null;
  descuento_motivo_codigo: string | null;
  descuento_autorizado: string | null;
  descuento_rechazado: string | null;
  descuento_resuelto_por: string | null;
  descuento_resuelto_motivo: string | null;
}

/** La cita como está guardada. Las horas, `YYYY-MM-DDTHH:mm:ss` de La Paz. */
export interface CitaFila {
  id_cita: string;
  version: number;
  estado: EstadoCita;
  estado_registro: 'Activo' | 'Inactivo';
  id_serie: string | null;
  id_tutor: string;
  id_aula: string;
  id_materia_tree: string;
  motivo: string;
  nota: string | null;
  inicio: string;
  fin: string;
  tarifa_tutor_hora: string;
  atraso_motivo: string | null;
  atraso_por: string | null;
  atraso_registrado: string | null;
  cancelacion_motivo: string | null;
  cancelacion_detalle: string | null;
  cancelacion_fuera_de_plazo: boolean | null;
  pago_tutor_cargo: string | null;
  id_cita_anterior: string | null;
  reprogramacion_motivo: string | null;
  numero: string | null;
  id_clase: string | null;
  /** La inició el reloj, no una persona. */
  iniciada_sola: boolean;
  alumnos: AlumnoFila[];
}

export type CitaNueva = Omit<
  CitaFila,
  'id_cita' | 'version' | 'numero' | 'id_clase' | 'iniciada_sola' | 'estado' | 'estado_registro'
>;
export interface SerieFila {
  id_serie: string;
  dias: number[];
  hasta: string;
  cada_semanas: number;
  /** Si se eligió por número de clases. */
  termina_tras: number | null;
}
export type SerieNueva = Omit<SerieFila, 'id_serie'>;

/** Lo que un cambio de agenda puede escribir. Número, clase y dictado tienen su propio camino. */
const TIPO_COLUMNA: Record<string, string> = {
  estado: 'text',
  estado_registro: 'text',
  id_serie: 'bigint',
  id_tutor: 'bigint',
  id_aula: 'bigint',
  id_materia_tree: 'bigint',
  motivo: 'text',
  nota: 'text',
  inicio: 'timestamp',
  fin: 'timestamp',
  tarifa_tutor_hora: 'numeric',
  atraso_motivo: 'text',
  atraso_por: 'bigint',
  atraso_registrado: 'timestamptz',
  cancelacion_motivo: 'text',
  cancelacion_detalle: 'text',
  cancelacion_fuera_de_plazo: 'boolean',
  pago_tutor_cargo: 'numeric',
  id_cita_anterior: 'bigint',
  reprogramacion_motivo: 'text',
};
const TIPO_ALUMNO: Record<string, string> = {
  estado: 'text',
  id_tarifa_clase: 'bigint',
  precio_hora: 'numeric',
  precio: 'numeric',
  precio_si_falta: 'numeric',
  cargo: 'numeric',
  descuento_monto: 'numeric',
  descuento_motivo: 'text',
  descuento_por: 'bigint',
  descuento_motivo_codigo: 'text',
  descuento_autorizado: 'numeric',
  descuento_rechazado: 'numeric',
  descuento_resuelto_por: 'bigint',
  descuento_resuelto_motivo: 'text',
};
const COLUMNAS = Object.keys(TIPO_COLUMNA);
const ALTA = COLUMNAS.filter((columna) => !['estado', 'estado_registro'].includes(columna));
const COLUMNAS_ALUMNO = Object.keys(TIPO_ALUMNO);
const definir = (tipos: Record<string, string>, columnas: string[]) =>
  columnas.map((columna) => `${columna} ${tipos[columna]}`).join(', ');

const hora = (columna: string) => `to_char(c.${columna}, 'YYYY-MM-DD"T"HH24:MI:SS')`;
const texto = (alias: string, columnas: string[]) =>
  columnas.map((columna) => `${alias}.${columna}::text AS ${columna}`).join(', ');

const LEER = `
  SELECT c.version_registro AS version, c.cancelacion_fuera_de_plazo, c.iniciada_sola, ${hora('inicio')} AS inicio, ${hora('fin')} AS fin,
         ${texto('c', [
           'id_cita',
           'numero',
           'id_clase',
           ...COLUMNAS.filter((columna) => !['inicio', 'fin', 'cancelacion_fuera_de_plazo'].includes(columna)),
         ])},
         (SELECT COALESCE(json_agg(a ORDER BY a.orden), '[]') FROM (
           SELECT e.id_cita_estudiante AS orden, e.id_estudiante::text, ${texto('e', COLUMNAS_ALUMNO)}
             FROM servicios_educativos.cita_estudiante e WHERE e.id_cita = c.id_cita) a) AS alumnos
    FROM servicios_educativos.cita c`;

@Injectable()
export class CitasRepository {
  /** Para escribir: exige tener ya el turno de la agenda, que hace innecesario bloquear filas. */
  async leer(db: Db, condicion: string, valores: unknown[]): Promise<CitaFila[]> {
    return (await db.query(`${LEER} WHERE ${condicion} ORDER BY c.inicio, c.id_cita`, valores)) as CitaFila[];
  }

  async una(db: Db, sesion: SesionAgenda, id: string): Promise<CitaFila | undefined> {
    if (!/^[1-9]\d{0,17}$/.test(id)) return undefined;
    const [cita] = await this.leer(
      db,
      `c.id_cita = $1 AND c.estado_registro = 'Activo' AND ($2::bigint IS NULL OR c.id_tutor = $2)`,
      [id, sesion.soloLoMio ? sesion.idTutor : null],
    );
    return cita;
  }

  /** Devuelve los ids en el mismo orden. */
  async crear(manager: EntityManager, idPersona: string, citas: CitaNueva[]): Promise<string[]> {
    const filas = citas.map((cita, orden) => ({ ...cita, alumnos: undefined, orden }));
    const creadas = (await manager.query(
      `INSERT INTO servicios_educativos.cita (id_usuario_creador, ${ALTA.join(', ')})
       SELECT $2, ${ALTA.join(', ')} FROM jsonb_to_recordset($1::jsonb) AS x(orden int, ${definir(TIPO_COLUMNA, ALTA)})
        ORDER BY orden RETURNING id_cita::text`,
      [JSON.stringify(filas), idPersona],
    )) as Array<{ id_cita: string }>;
    const ids = creadas.map(({ id_cita }) => id_cita);
    await this.guardarAlumnos(
      manager,
      idPersona,
      ids.map((id_cita, i) => ({ id_cita, alumnos: citas[i].alumnos })),
    );
    return ids;
  }

  async guardar(manager: EntityManager, idPersona: string, citas: CitaFila[]): Promise<void> {
    const filas = citas.map((cita) => ({ ...cita, alumnos: undefined }));
    await manager.query(
      `UPDATE servicios_educativos.cita c
          SET id_usuario_modificacion = $2, ${COLUMNAS.map((columna) => `${columna} = x.${columna}`).join(', ')}
         FROM jsonb_to_recordset($1::jsonb) AS x(id_cita bigint, ${definir(TIPO_COLUMNA, COLUMNAS)})
        WHERE c.id_cita = x.id_cita`,
      [JSON.stringify(filas), idPersona],
    );
  }

  /** Alta o cambio de cada alumno. Los que ya no vienen quedan RETIRADO si así llegan en la lista. */
  async guardarAlumnos(
    manager: EntityManager,
    idPersona: string,
    citas: Array<Pick<CitaFila, 'id_cita' | 'alumnos'>>,
  ): Promise<void> {
    const filas = citas.flatMap(({ id_cita, alumnos }, i) =>
      alumnos.map((alumno, j) => ({ ...alumno, id_cita, orden: i * 1000 + j })),
    );
    await manager.query(
      `INSERT INTO servicios_educativos.cita_estudiante (id_usuario_creador, id_cita, id_estudiante, ${COLUMNAS_ALUMNO.join(', ')})
       SELECT $2, id_cita, id_estudiante, ${COLUMNAS_ALUMNO.join(', ')}
         FROM jsonb_to_recordset($1::jsonb)
           AS x(orden int, id_cita bigint, id_estudiante bigint, ${definir(TIPO_ALUMNO, COLUMNAS_ALUMNO)}) ORDER BY orden
       ON CONFLICT (id_cita, id_estudiante) DO UPDATE
         SET id_usuario_modificacion = $2, ${COLUMNAS_ALUMNO.map((columna) => `${columna} = EXCLUDED.${columna}`).join(', ')}`,
      [JSON.stringify(filas), idPersona],
    );
  }

  async crearSerie(manager: EntityManager, idPersona: string, serie: SerieNueva, anterior?: string | null) {
    const [{ id_serie }] = (await manager.query(
      `INSERT INTO servicios_educativos.cita_serie (dias, hasta, cada_semanas, termina_tras, id_serie_anterior, id_usuario_creador)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id_serie::text`,
      [serie.dias, serie.hasta, serie.cada_semanas, serie.termina_tras, anterior ?? null, idPersona],
    )) as Array<{ id_serie: string }>;
    return id_serie;
  }

  async leerSerie(db: Db, idSerie: string): Promise<SerieFila> {
    const [serie] = (await db.query(
      `SELECT id_serie::text, dias, hasta::text, cada_semanas, termina_tras FROM servicios_educativos.cita_serie WHERE id_serie = $1`,
      [idSerie],
    )) as SerieFila[];
    return serie;
  }

  /** Cada cuántas semanas no cambia. Lo que anotó una versión anterior no trae `termina_tras`: queda como está. */
  async guardarSerie(manager: EntityManager, { id_serie, dias, hasta, termina_tras: tras }: SerieFila): Promise<void> {
    await manager.query(
      `UPDATE servicios_educativos.cita_serie
          SET dias = $2, hasta = $3, termina_tras = CASE WHEN $4::boolean THEN $5::smallint ELSE termina_tras END WHERE id_serie = $1`,
      [id_serie, dias, hasta, tras !== undefined, tras ?? null],
    );
  }
}
