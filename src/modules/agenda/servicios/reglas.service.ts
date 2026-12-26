import { Injectable } from '@nestjs/common';
import type { Reglas } from '../dominio/tipos';
import type { Db } from './sesion-agenda.service';

/** Reglas de la agenda vigentes en cada fecha. */
@Injectable()
export class ReglasService {
  async porFecha(db: Db, fechas: string[]): Promise<Map<string, Reglas>> {
    const filas = (await db.query(
      `SELECT f::text AS fecha, to_char(r.hora_apertura, 'HH24:MI') AS hora_apertura, to_char(r.hora_cierre, 'HH24:MI') AS hora_cierre,
              r.minutos_antes_iniciar, r.minutos_espera_falta, r.horas_aviso_cancelacion,
              r.porcentaje_cobro_tardio::float8, r.porcentaje_pago_tardio::float8,
              r.duracion_minima_minutos, r.duracion_maxima_minutos,
              r.serie_max_clases, r.serie_max_dias, r.minutos_para_deshacer, r.vigencia_paquete_dias,
              r.rebaja_maxima_porcentaje::float8
         FROM unnest($1::date[]) AS f
        CROSS JOIN LATERAL (
          SELECT * FROM servicios_educativos.agenda_regla
           WHERE vigente_desde <= f AND LOWER(estado_registro) = 'activo' ORDER BY vigente_desde DESC LIMIT 1) r`,
      [[...new Set(fechas)]],
    )) as Array<Reglas & { fecha: string }>;
    return new Map(filas.map(({ fecha, ...reglas }) => [fecha, reglas]));
  }

  async vigente(db: Db, fecha: string): Promise<Reglas> {
    return (await this.porFecha(db, [fecha])).get(fecha) as Reglas;
  }
}
