import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { leerPaginacion } from '../../common/utils/payload-columnas.util';
import { DE_BAJA, hora, nombre, TOTALES } from './cierre-caja.consulta';
import { Filtros, leerFiltros } from './filtros';

type Fila = Record<string, unknown>;

/**
 * Sin decir desde cuándo: lo reciente, y todo lo que tenga efectivo sin cerrar desde que se cierran cajas. Los días
 * anteriores al primer cierre quedaron todos sin cerrar.
 */
const DIAS = 31;
const FILTROS: Filtros = {
  desde: { sql: 'm.fecha >= $?::date', valido: /./ },
  hasta: { sql: 'm.fecha <= $?::date', valido: /./ },
  id_cajero: { sql: 'm.cajero = $?::bigint', valido: /^\d{1,18}$/ },
  id_tienda: { sql: 'm.id_tienda = $?::bigint', valido: /^\d{1,18}$/ },
};

/** Cajas que movieron dinero y nadie cerró, o se reabrieron y no se volvieron a cerrar. */
@Injectable()
export class CajasSinCerrarService {
  constructor(private readonly dataSource: DataSource) {}

  async listar(query: Record<string, unknown>) {
    const { limit, offset } = leerPaginacion(query);
    const reciente = hoyLaPaz(new Date(Date.now() - DIAS * 24 * 60 * 60 * 1000));
    const { where, valores } = leerFiltros(FILTROS, query);
    const conRango = Boolean(query.desde || query.hasta);
    const vigentes = conRango
      ? ''
      : `HAVING m.fecha >= '${reciente}' OR (SUM(m.efectivo) <> 0
           AND m.fecha >= COALESCE((SELECT MIN(p.fecha) FROM contabilidad.cierre_caja p), '-infinity'))`;
    const cajas = `SELECT m.fecha, m.cajero, m.id_tienda, ${TOTALES}, MAX(m.fecha_registro) AS ultimo
        FROM contabilidad.v_movimiento_caja m
       WHERE m.id_cierre IS NULL AND m.cajero IS NOT NULL AND m.id_tienda IS NOT NULL AND ${where}
       GROUP BY m.fecha, m.cajero, m.id_tienda ${vigentes}`;
    const [[{ total }], data] = (await Promise.all([
      this.dataSource.query(`SELECT COUNT(*)::int AS total FROM (${cajas}) c`, valores),
      this.dataSource.query(
        `SELECT c.fecha::text AS fecha, c.cajero AS id_cajero, ${nombre('ca')} AS cajero, ${DE_BAJA('c.cajero')} AS cajero_de_baja, c.id_tienda, ti.nombre AS tienda,
                c.ventas, c.anulaciones, c.salidas, c.efectivo_salidas, c.efectivo, c.qr, ${hora('c.ultimo')} AS ultimo_movimiento,
                (SELECT r.numero FROM contabilidad.cierre_caja r
                  WHERE r.id_cajero = c.cajero AND r.id_tienda = c.id_tienda AND r.fecha = c.fecha
                  ORDER BY r.id_cierre DESC LIMIT 1) AS reabierto
           FROM (${cajas}) c
           LEFT JOIN persona.persona ca ON ca.id_persona = c.cajero
           LEFT JOIN infraestructura.tienda ti ON ti.id_tienda = c.id_tienda
          ORDER BY c.fecha DESC, ti.nombre, cajero, c.cajero LIMIT ${limit} OFFSET ${offset}`,
        valores,
      ),
    ])) as [Array<{ total: number }>, Fila[]];
    return { success: true, message: 'Cajas sin cerrar.', data, total, limit, offset };
  }
}
