import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { bloquearTutor, conflicto, Db, exigirClave, exigirOtraPersona, noEncontrado } from '../cobros.comun';
import type { CursoPagadoAparteDto } from './liquidaciones.dto';
import type { Renglon } from './liquidaciones.lectura';

export interface AjusteAnterior {
  id: string;
  numero: string | null;
  desde: string;
  hasta: string | null;
  ajuste: string;
  motivo: string | null;
}

/**
 * Las horas de curso en el pago al tutor. Antes de entrar solas se pagaban con ajustes a mano: por eso
 * se avisa de los que haya en el mismo periodo y se puede anotar lo que ya se pagó así.
 */
@Injectable()
export class CursosEnLiquidacion {
  constructor(private readonly idempotencia: IdempotenciaService) {}

  ajustes(db: Db, idTutor: string, desde: string, hasta: string): Promise<AjusteAnterior[]> {
    return db.query(
      `SELECT id_pago_tutor::text AS id, numero, periodo_inicio::date::text AS desde, periodo_fin::date::text AS hasta,
              ajustes::numeric(12,2)::text AS ajuste, motivo_ajuste AS motivo
         FROM contabilidad.pago_tutor
        WHERE id_tutor = $1 AND estado_pago <> 'ANULADO' AND ajustes <> 0
          AND periodo_inicio::date <= $3 AND COALESCE(periodo_fin, periodo_inicio)::date >= $2 ORDER BY periodo_inicio, id_pago_tutor`,
      [idTutor, desde, hasta],
    ) as Promise<AjusteAnterior[]>;
  }

  async sinAsistencia(db: Db, idTutor: string, desde: string, hasta: string): Promise<number> {
    const [{ n }] = (await db.query(
      `SELECT COUNT(*)::int AS n FROM servicios_educativos.v_sesion_curso
        WHERE id_tutor = $1 AND inicio::date BETWEEN $2 AND $3 AND sin_asistencia`,
      [idTutor, desde, hasta],
    )) as Array<{ n: number }>;
    return n;
  }

  /** Nadie cambia estas sesiones mientras se liquidan: lo que se lee después es lo que se paga. */
  async fijar(manager: EntityManager, idTutor: string, desde: string, hasta: string): Promise<void> {
    await manager.query(
      `SELECT 1 FROM servicios_educativos.clase_curso WHERE id_tutor = $1 AND fecha BETWEEN $2 AND $3 ORDER BY id_clase_curso FOR SHARE`,
      [idTutor, desde, hasta],
    );
  }

  async exigirSinAjustes(db: Db, idTutor: string, desde: string, hasta: string, clases: Renglon[]): Promise<void> {
    if (!clases.some(({ concepto }) => concepto === 'CURSO')) return;
    const ajustes = await this.ajustes(db, idTutor, desde, hasta);
    if (!ajustes.length) return;
    throw conflicto(
      'AJUSTES_EN_EL_PERIODO',
      'Hay ajustes a mano en este periodo que podrían haber pagado ya estos cursos. Revísalos y confirma, o anota los cursos como ya pagados.',
      { ajustes },
    );
  }

  marcar(idPersona: string, cuerpo: CursoPagadoAparteDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    return this.idempotencia.ejecutar('liquidacion.curso-pagado', solicitud, cuerpo, async (manager) => {
      const sesiones = await this.tomar(manager, idPersona, cuerpo.sesiones);
      const { length } = (await manager.query(
        `INSERT INTO contabilidad.clase_curso_pagada_aparte (id_clase_curso, motivo, id_usuario_creador)
         SELECT v.id_clase_curso, $2, $3 FROM contabilidad.v_pendientes_pago_tutor v WHERE v.id_clase_curso = ANY ($1::bigint[]) RETURNING 1`,
        [sesiones, cuerpo.motivo, idPersona],
      )) as unknown[];
      if (length === sesiones.length) return { marcadas: length };
      throw conflicto(
        'TRANSICION_NO_PERMITIDA',
        'Alguna de esas clases ya no está por pagar. Vuelve a calcular el pago.',
      );
    });
  }

  quitar(idPersona: string, cuerpo: CursoPagadoAparteDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    return this.idempotencia.ejecutar('liquidacion.curso-por-pagar', solicitud, cuerpo, async (manager) => {
      const sesiones = await this.tomar(manager, idPersona, cuerpo.sesiones);
      await manager.query(
        `UPDATE contabilidad.clase_curso_pagada_aparte SET quitada_por = $2, quitada_en = now()
          WHERE id_clase_curso = ANY ($1::bigint[]) AND quitada_en IS NULL`,
        [sesiones, idPersona],
      );
      return { devueltas: sesiones.length };
    });
  }

  /** Lo anotado como ya pagado en el periodo, para poder deshacerlo. */
  aparte(db: Db, idTutor: string, desde: string, hasta: string) {
    return db.query(
      `SELECT k.id_clase_curso::text, cv.nombre_version AS curso, k.fecha::text, x.motivo
         FROM contabilidad.clase_curso_pagada_aparte x JOIN servicios_educativos.clase_curso k USING (id_clase_curso)
         JOIN servicios_educativos.curso_version cv USING (id_curso_version)
        WHERE x.quitada_en IS NULL AND k.id_tutor = $1 AND k.fecha BETWEEN $2 AND $3 ORDER BY k.fecha, k.id_clase_curso`,
      [idTutor, desde, hasta],
    ) as Promise<Array<{ id_clase_curso: string; curso: string; fecha: string; motivo: string }>>;
  }

  private async tomar(manager: EntityManager, idPersona: string, ids: string[]): Promise<string[]> {
    const sesiones = [...new Set(ids)];
    const filas = (await manager.query(
      `SELECT id_tutor::text AS tutor, COUNT(*)::int AS n FROM servicios_educativos.clase_curso
        WHERE id_clase_curso = ANY ($1::bigint[]) AND id_tutor IS NOT NULL GROUP BY 1 ORDER BY 1`,
      [sesiones],
    )) as Array<{ tutor: string; n: number }>;
    if (filas.reduce((total, { n }) => total + n, 0) !== sesiones.length)
      throw noEncontrado('No se encontró alguna de esas clases.');
    for (const { tutor } of filas) {
      await bloquearTutor(manager, tutor);
      await exigirOtraPersona(manager, tutor, idPersona, 'Es tu propio pago');
    }
    // Espera la asistencia que se esté guardando: si se queda sin presentes, ya no está por pagar.
    await manager.query(
      `SELECT 1 FROM servicios_educativos.clase_curso WHERE id_clase_curso = ANY ($1::bigint[]) ORDER BY id_clase_curso FOR SHARE`,
      [sesiones],
    );
    return sesiones;
  }
}
