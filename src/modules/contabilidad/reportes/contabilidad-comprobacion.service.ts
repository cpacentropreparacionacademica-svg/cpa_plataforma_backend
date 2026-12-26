import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { conGestion, inicioDeGestion, pideCierre, sinCierre } from './gestion-reporte.util';
import { construirPaginacion, parsePaginacion, parseRangoFechas, toImporte } from './reportes-query.util';

/** Balance de comprobación de sumas y saldos, agregado y paginado en base de datos. */
@Injectable()
export class ContabilidadComprobacionService {
  constructor(private readonly dataSource: DataSource) {}

  async getBalanceComprobacion(consulta: Record<string, unknown>) {
    const query = await conGestion(this.dataSource, consulta);
    const rango = parseRangoFechas(query);
    const paginacion = parsePaginacion(query);
    const incluirCierre = pideCierre(query, false);
    const [inicio, inicioDesde] = await Promise.all([
      inicioDeGestion(this.dataSource, rango.hasta),
      inicioDeGestion(this.dataSource, rango.desde),
    ]);

    /*
     * Por cuenta: lo anterior al rango y lo del rango. Ingresos y gastos empiezan de cero cada
     * gestión; si la anterior sigue sin cerrar, lo suyo se informa aparte y no se mezcla.
     */
    const cuentas = `
      SELECT id_cuenta, codigo_cuenta, nombre_cuenta, tipo_reporte, sub_tipo, naturaleza_saldo,
             COALESCE(SUM(debe) FILTER (WHERE fecha_transaccion >= $1::date), 0)  AS debe,
             COALESCE(SUM(haber) FILTER (WHERE fecha_transaccion >= $1::date), 0) AS haber,
             COALESCE(SUM(debe - haber) FILTER (WHERE fecha_transaccion < $1::date
               AND (tipo_reporte <> 'RESULTADOS' OR $4::date IS NULL OR fecha_transaccion >= $4::date)), 0) AS inicial,
             COALESCE(SUM(debe - haber) FILTER (WHERE fecha_transaccion < $1::date
               AND tipo_reporte = 'RESULTADOS' AND fecha_transaccion < $4::date), 0) AS sin_cerrar,
             COUNT(*) FILTER (WHERE fecha_transaccion >= $1::date) AS movimientos
        FROM contabilidad.v_movimiento_libro
       WHERE fecha_transaccion <= $2::date AND ($5 OR ${sinCierre('$3')})
       GROUP BY id_cuenta, codigo_cuenta, nombre_cuenta, tipo_reporte, sub_tipo, naturaleza_saldo`;
    const parametros = [rango.desde, rango.hasta, inicio, incluirCierre ? null : inicioDesde, incluirCierre];
    const conDatos = `movimientos > 0 OR inicial <> 0`;

    const [totales] = (await this.dataSource.query(
      `SELECT COUNT(*) FILTER (WHERE ${conDatos})::bigint AS total_items, COALESCE(SUM(debe), 0) AS total_debe, COALESCE(SUM(haber), 0) AS total_haber,
              COALESCE(SUM(GREATEST(inicial, 0)), 0) AS inicial_deudor, COALESCE(SUM(GREATEST(-inicial, 0)), 0) AS inicial_acreedor,
              COALESCE(SUM(GREATEST(inicial + debe - haber, 0)), 0) AS final_deudor,
              COALESCE(SUM(GREATEST(haber - debe - inicial, 0)), 0) AS final_acreedor, COALESCE(-SUM(sin_cerrar), 0) AS sin_cerrar
         FROM (${cuentas}) c`,
      parametros,
    )) as Array<Record<string, unknown>>;
    const filas = (await this.dataSource.query(
      `SELECT c.*, debe - haber AS saldo, inicial + debe - haber AS final FROM (${cuentas}) c
        WHERE ${conDatos} ORDER BY codigo_cuenta ASC LIMIT $6 OFFSET $7`,
      [...parametros, paginacion.pageSize, paginacion.offset],
    )) as Array<Record<string, unknown>>;

    const totalDebe = toImporte(totales?.total_debe);
    const totalHaber = toImporte(totales?.total_haber);
    return {
      items: filas.map((cuenta) => {
        const saldo = Number(cuenta.saldo ?? 0);
        return {
          idCuenta: Number(cuenta.id_cuenta),
          codigo: cuenta.codigo_cuenta,
          nombre: cuenta.nombre_cuenta,
          tipoReporte: cuenta.tipo_reporte,
          subTipo: cuenta.sub_tipo,
          naturaleza: cuenta.naturaleza_saldo,
          saldoInicial: toImporte(cuenta.inicial),
          debe: toImporte(cuenta.debe),
          haber: toImporte(cuenta.haber),
          saldoDeudor: toImporte(saldo > 0 ? saldo : 0),
          saldoAcreedor: toImporte(saldo < 0 ? -saldo : 0),
          saldoFinal: toImporte(cuenta.final),
        };
      }),
      pagination: construirPaginacion(paginacion, Number(totales?.total_items ?? 0)),
      resumen: {
        rango,
        totalDebe,
        totalHaber,
        cuadrado: totalDebe === totalHaber,
        inicialDeudor: toImporte(totales?.inicial_deudor),
        inicialAcreedor: toImporte(totales?.inicial_acreedor),
        finalDeudor: toImporte(totales?.final_deudor),
        finalAcreedor: toImporte(totales?.final_acreedor),
        // Resultado de gestiones anteriores que nadie cerró: explica por qué los saldos iniciales no cuadran.
        resultadosSinCerrar: toImporte(totales?.sin_cerrar),
      },
    };
  }
}
