import { BadRequestException, HttpStatus, Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import type { Envoltura } from '../../common/repositories/crud.repository';
import { AHORA } from '../agenda/servicios/citas.lectura';
import { INSTANTE, PERSONAS } from '../avisos/avisos.sql';
import type { ResourceConfig } from '../resource-registry';

export const CONFIRMA = 'confirma_con_clases';
const QUE = ['TUTOR', 'ALUMNO'] as const;
type Que = (typeof QUE)[number];
const RECURSOS: Record<string, readonly Que[]> = {
  persona_tutor: ['TUTOR'],
  persona_estudiante: ['ALUMNO'],
  // Darla de baja entera es también dar de baja lo que sea: tutor, alumno o los dos.
  persona: QUE,
};

interface Ficha {
  que: Que;
  /** `id_tutor` o `id_persona` del alumno. */
  id: string;
  nombre: string;
}
interface PorDar {
  clases: number;
  desde: string;
}

/** Quita la confirmación de lo que se va a guardar: no es un dato del registro. */
export function sinConfirmacion(resource: ResourceConfig, datos: Record<string, unknown>) {
  if (!(resource.tableName in RECURSOS) || !(CONFIRMA in datos)) return { datos, confirma: false };
  const { [CONFIRMA]: confirma, ...resto } = datos;
  if (typeof confirma !== 'boolean') throw new BadRequestException('Indica con sí o no si confirmas la baja.');
  return { datos: resto, confirma };
}

/**
 * Dar de baja a un tutor o a un alumno con clases por dar: se dice cuántas y desde cuándo, y no se hace salvo
 * que se confirme. Confirmado, coordinación recibe un aviso, porque esas clases siguen en el calendario.
 */
@Injectable()
export class BajaConClases {
  /** Lo que rodea al guardado, en su misma transacción. `confirma`: por cada registro. */
  alEditar(
    resource: ResourceConfig,
    ids: Array<Record<string, unknown>>,
    confirma: boolean[],
    autor = '0',
  ): Envoltura | undefined {
    const que = RECURSOS[resource.tableName];
    if (!que) return undefined;
    const [llave] = resource.primaryKeys;
    const suyos = (cuales: boolean[]) => ids.filter((_, i) => cuales[i]).map(({ [llave]: id }) => String(id));
    const [todos, confirmados] = [suyos(ids.map(() => true)), suyos(confirma)];
    return async (manager, guardar) => {
      // Antes de leer: así nadie le agenda otra clase entre la lectura y la baja.
      await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
      const antes = await this.activas(manager, que, llave, todos);
      const guardado = await guardar();
      const quedan = new Set((await this.activas(manager, que, llave, todos)).map(clave));
      const acepta = new Set((await this.fichas(manager, que, llave, confirmados)).map(clave));
      for (const ficha of antes.filter((una) => !quedan.has(clave(una)))) {
        const { clases, desde } = await this.porDar(manager, ficha);
        if (!clases) continue;
        if (!acepta.has(clave(ficha))) throw conPorDar(ficha, { clases, desde });
        await this.avisar(manager, ficha, { clases, desde }, autor);
      }
      return guardado;
    };
  }

  private activas(manager: EntityManager, que: readonly Que[], llave: string, ids: string[]) {
    return this.fichas(manager, que, llave, ids, true);
  }

  private async fichas(manager: EntityManager, que: readonly Que[], llave: string, ids: string[], activas = false) {
    const validos = ids.filter((id) => /^[1-9]\d{0,17}$/.test(id));
    if (!validos.length) return [];
    return manager.query(
      `SELECT * FROM (
         SELECT 'TUTOR' AS que, t.id_tutor::text AS id, t.id_tutor, t.id_persona, t.estado_registro IS NOT FALSE AS activa FROM persona.persona_tutor t
         UNION ALL
         SELECT 'ALUMNO', e.id_persona::text, NULL, e.id_persona, e.estado_registro IS NOT FALSE FROM persona.persona_estudiante e) f
       CROSS JOIN LATERAL (SELECT CONCAT_WS(' ', p.nombres, p.apellidos) AS nombre FROM persona.persona p
                            WHERE p.id_persona = f.id_persona AND (NOT $3 OR LOWER(COALESCE(p.estado_registro, 'activo')) = 'activo')) p
        WHERE f.que = ANY ($2::text[]) AND f.${llave === 'id_tutor' ? 'id_tutor' : 'id_persona'} = ANY ($1::bigint[]) AND (NOT $3 OR f.activa)
        ORDER BY f.que, f.id`,
      [validos, que, activas],
    ) as Promise<Ficha[]>;
  }

  /** Las suyas que no terminaron: particulares, y las de curso que da o en las que está matriculado. */
  private async porDar(manager: EntityManager, { que, id }: Ficha): Promise<PorDar> {
    const [cita, sesion] =
      que === 'TUTOR'
        ? ['c.id_tutor = $1', 'k.id_tutor = $1']
        : [
            `EXISTS (SELECT 1 FROM servicios_educativos.cita_estudiante a
                      WHERE a.id_cita = c.id_cita AND a.id_estudiante = $1 AND a.estado <> 'RETIRADO')`,
            `EXISTS (SELECT 1 FROM servicios_educativos.inscripcion_curso i
                      WHERE i.id_curso_version = k.id_curso_version AND i.id_estudiante = $1 AND i.estado = 'ACTIVA'
                        AND LOWER(COALESCE(i.estado_registro, 'activo')) = 'activo')`,
          ];
    const [hay] = (await manager.query(
      `SELECT COUNT(*)::int AS clases, to_char(MIN(inicio), 'YYYY-MM-DD"T"HH24:MI') AS desde FROM (
         SELECT c.inicio FROM servicios_educativos.cita c
          WHERE c.estado_registro = 'Activo' AND c.estado IN ('PROGRAMADA', 'EN_CURSO') AND c.fin > ${AHORA} AND ${cita}
         UNION ALL
         SELECT k.fecha + k.hora_inicio_real FROM servicios_educativos.clase_curso k
          WHERE k.estado_registro IS NOT FALSE AND k.estado IN ('Programada', 'En curso')
            AND k.fecha + k.hora_fin_real > ${AHORA} AND ${sesion}) x`,
      [id],
    )) as PorDar[];
    return hay;
  }

  /** A quien coordina, menos quien hizo la baja. Sin nombrar al alumno: puede verse en una pantalla bloqueada. */
  private async avisar(manager: EntityManager, { que, nombre }: Ficha, { clases, desde }: PorDar, autor: string) {
    const quien = que === 'TUTOR' ? nombre.slice(0, 80) : 'Un alumno';
    const cuantas = clases === 1 ? 'una clase' : `${clases} clases`;
    const texto = `${quien} quedó de baja y tiene ${cuantas} por dar, desde el ${dia(desde)} a las ${desde.slice(11, 16)}.`;
    await manager.query(
      `WITH nuevo AS (
         INSERT INTO servicios_educativos.aviso (id_persona, tipo, titulo, texto, enlace, creado, vence)
         SELECT p.id_persona, 'BAJA_CON_CLASES', $2, $3, $4, ${INSTANTE}, ${INSTANTE} + interval '1 day'
           FROM (${PERSONAS}) p WHERE p.coordina AND p.pendientes AND p.id_persona <> $1 RETURNING id_aviso, id_persona)
       INSERT INTO servicios_educativos.aviso_envio (id_aviso, id_dispositivo, proximo)
       SELECT n.id_aviso, d.id_dispositivo, ${INSTANTE} FROM nuevo n JOIN servicios_educativos.aviso_dispositivo d USING (id_persona)`,
      [
        ...[autor, que === 'TUTOR' ? 'Tutor de baja con clases' : 'Alumno de baja con clases'],
        ...[texto, `/calendario?fecha=${desde.slice(0, 10)}`],
      ],
    );
  }
}

const clave = ({ que, id }: Ficha) => `${que}-${id}`;
const dia = (momento: string) => `${momento.slice(8, 10)}/${momento.slice(5, 7)}/${momento.slice(0, 4)}`;
const conPorDar = ({ que, nombre }: Ficha, { clases, desde }: PorDar) => {
  const tiene = clases === 1 ? 'tiene una clase' : `tiene ${clases} clases`;
  const mensaje = `${nombre} todavía ${tiene} por dar, desde el ${dia(desde)}. Pásalas o cancélalas, o confirma la baja.`;
  return new ErrorNegocio(HttpStatus.CONFLICT, mensaje, {
    ...{ code: 'CON_CLASES_POR_DAR', field: 'estado_registro' },
    datos: { clases, desde, de: que },
  });
};
