import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AlcancePersona, exigirAlcance } from '../../common/propiedad/alcance-tutor';
import { RecursoPropioService } from '../../common/propiedad/recurso-propio.service';
import { exigirFecha, hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { MIS_MOVIMIENTOS, MIS_VENTAS } from './recursos-propios';

type Fila = Record<string, unknown>;

/** Lo que una caja muestra de sí misma. Vender y anular son procesos de contabilidad. */
@Injectable()
export class CajaService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly propios: RecursoPropioService,
  ) {}

  /** Cuánto dinero debería haber en la caja por lo de un día: cobros menos anulaciones. */
  async resumen(alcance: AlcancePersona, fecha?: string): Promise<Fila> {
    const dia = fecha ? exigirFecha(fecha, 'fecha') : hoyLaPaz();
    const [totales] = (await this.dataSource.query(
      `SELECT COUNT(*) FILTER (WHERE m.tipo = 'COBRO')::int AS ventas,
              COUNT(*) FILTER (WHERE m.tipo = 'ANULACION')::int AS anulaciones,
              COALESCE(SUM(m.efectivo), 0) AS efectivo, COALESCE(SUM(m.qr), 0) AS qr,
              COALESCE(SUM(m.efectivo + m.qr), 0) AS total
         FROM ${MIS_MOVIMIENTOS.desde} WHERE ${MIS_MOVIMIENTOS.pertenece} AND m.fecha = $2::date`,
      [exigirAlcance(alcance).idPersona, dia],
    )) as Fila[];
    return { fecha: dia, ...totales };
  }

  /** Productos de una venta propia, también si fue anulada. Sin costos ni cuentas. */
  async venta(alcance: AlcancePersona, id: string): Promise<Fila> {
    const venta = await this.propios.obtener(MIS_VENTAS, alcance, id);
    const productos: unknown = await this.dataSource.query(
      `SELECT d.numero_linea AS linea, d.id_producto_tienda AS id_bien, d.descripcion, d.cantidad, d.precio_unitario,
              d.monto_descuento AS descuento, d.monto_total AS total
         FROM contabilidad.transaccion_detalle_venta d WHERE d.id_transaccion = $1 ORDER BY d.numero_linea`,
      [id],
    );
    return { ...venta, productos };
  }
}
