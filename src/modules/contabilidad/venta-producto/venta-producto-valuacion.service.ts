import { HttpStatus, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { redondear, toMoneyNumber } from '../../../common/utils/accounting.util';
import { BienVendible, ConsumoLote, Existencias, LoteDisponible } from './venta-producto.types';

/** Orden de consumo de lotes por método de valuación. */
const ORDEN_POR_METODO: Record<BienVendible['metodoValuacion'], 'ASC' | 'DESC'> = {
  PEPS: 'ASC',
  UEPS: 'DESC',
  PROM: 'ASC',
};

const CENTAVOS = 2;
const MILLONESIMAS = 6;

/**
 * Resuelve de qué lotes sale la mercadería vendida y a qué costo.
 *
 * El costo de cada salida se calcula en bolivianos exactos y con redondeo acumulado: la
 * suma de lo que sale de un lote (o del promedio) es siempre lo que costó. El costo
 * unitario conserva seis decimales y es informativo.
 */
@Injectable()
export class VentaProductoValuacionService {
  /**
   * `existencias` se comparte entre las líneas de una misma venta: la segunda línea del
   * mismo producto ve lo que dejó la primera. Sin ella, se leen de la base.
   */
  async resolverConsumos(
    manager: EntityManager,
    bien: BienVendible,
    cantidad: number,
    existencias?: Existencias,
  ): Promise<ConsumoLote[]> {
    if (!bien.controlaInventario) {
      // Servicios y bienes sin control de existencias se valúan al costo de referencia.
      return [
        { cantidad, costoUnitario: bien.costoReferencia, costoTotal: toMoneyNumber(cantidad * bien.costoReferencia) },
      ];
    }

    const estado = existencias ?? (await this.cargarExistencias(manager, bien));
    if (redondear(estado.cantidad - cantidad, MILLONESIMAS) < 0) {
      throw new ErrorNegocio(
        HttpStatus.CONFLICT,
        `Stock insuficiente de ${bien.nombre} (SKU ${bien.sku}): se solicitaron ${cantidad} y hay ${Math.max(estado.cantidad, 0)} disponibles.`,
        { code: 'STOCK_INSUFICIENTE', field: 'cantidad' },
      );
    }

    const porLote = estado.lotes.length > 0 ? this.repartirEnLotes(estado, cantidad) : [{ lote: undefined, cantidad }];
    // Sin lotes no hay capas que ordenar: PEPS y UEPS equivalen al promedio.
    const consumos =
      bien.metodoValuacion === 'PROM' || estado.lotes.length === 0
        ? this.costearPromedio(estado, porLote, cantidad)
        : this.costearPorLote(porLote);

    this.descontar(estado, porLote, consumos, cantidad);
    return consumos;
  }

  async cargarExistencias(manager: EntityManager, bien: BienVendible): Promise<Existencias> {
    const direccion = ORDEN_POR_METODO[bien.metodoValuacion];
    const rows = (await manager.query(
      `SELECT id_lote, fecha_compra, costo_unitario, cantidad_disponible
         FROM inventario.v_stock_bien_lote
        WHERE id_bien = $1 AND cantidad_disponible > 0
        ORDER BY fecha_compra ${direccion}, id_lote ${direccion}`,
      [bien.idBien],
    )) as Array<Record<string, unknown>>;

    const lotes = rows.map((row) => ({
      idLote: Number(row.id_lote),
      costoUnitario: Number(row.costo_unitario),
      disponible: Number(row.cantidad_disponible),
    }));
    const enLotes = redondear(
      lotes.reduce((total, lote) => total + lote.disponible, 0),
      MILLONESIMAS,
    );
    // Un lote con saldo negativo histórico reduce lo que de verdad queda del producto.
    const cantidad = lotes.length > 0 ? Math.min(enLotes, bien.cantidadDisponible) : bien.cantidadDisponible;
    return { lotes, cantidad, valor: this.valorDe(bien, lotes, cantidad) };
  }

  /** Lo que queda en libros; si el historial lo dejó sin valor, el costo de los lotes. */
  private valorDe(bien: BienVendible, lotes: LoteDisponible[], cantidad: number): number {
    if (bien.valorTotal && bien.valorTotal > 0 && bien.cantidadDisponible > 0) {
      return (bien.valorTotal * cantidad) / bien.cantidadDisponible;
    }
    const enLotes = lotes.reduce((total, lote) => total + lote.disponible, 0);
    if (enLotes > 0) {
      return (lotes.reduce((total, lote) => total + lote.disponible * lote.costoUnitario, 0) * cantidad) / enLotes;
    }
    return cantidad * (bien.costoPromedio || bien.costoReferencia);
  }

  private repartirEnLotes(estado: Existencias, cantidad: number) {
    const partes: Array<{ lote: LoteDisponible; cantidad: number }> = [];
    let pendiente = cantidad;
    for (const lote of estado.lotes) {
      if (pendiente <= 0) break;
      const tomado = Math.min(pendiente, lote.disponible);
      if (tomado <= 0) continue;
      partes.push({ lote, cantidad: tomado });
      pendiente = redondear(pendiente - tomado, MILLONESIMAS);
    }
    return partes;
  }

  /** PEPS/UEPS: cada lote sale a su costo. */
  private costearPorLote(partes: Array<{ lote?: LoteDisponible; cantidad: number }>): ConsumoLote[] {
    return partes.map(({ lote, cantidad }) => {
      const { idLote, costoUnitario, disponible } = lote as LoteDisponible;
      const antes = redondear(disponible * costoUnitario, CENTAVOS);
      const despues = redondear(redondear(disponible - cantidad, MILLONESIMAS) * costoUnitario, CENTAVOS);
      return { idLote, cantidad, costoUnitario, costoTotal: redondear(antes - despues, CENTAVOS) };
    });
  }

  /** Promedio: todas las salidas comparten el costo; la última se lleva lo que quede. */
  private costearPromedio(
    estado: Existencias,
    partes: Array<{ lote?: LoteDisponible; cantidad: number }>,
    cantidad: number,
  ): ConsumoLote[] {
    const costoUnitario = redondear(estado.valor / estado.cantidad, MILLONESIMAS);
    const costo =
      redondear(estado.cantidad - cantidad, MILLONESIMAS) === 0
        ? redondear(estado.valor, CENTAVOS)
        : redondear((estado.valor * cantidad) / estado.cantidad, CENTAVOS);

    let cantidadAcumulada = 0;
    let costoAcumulado = 0;
    return partes.map(({ lote, cantidad: tomado }) => {
      cantidadAcumulada += tomado;
      const hasta = redondear((costo * cantidadAcumulada) / cantidad, CENTAVOS);
      const costoTotal = redondear(hasta - costoAcumulado, CENTAVOS);
      costoAcumulado = hasta;
      return { ...(lote ? { idLote: lote.idLote } : {}), cantidad: tomado, costoUnitario, costoTotal };
    });
  }

  private descontar(
    estado: Existencias,
    partes: Array<{ lote?: LoteDisponible; cantidad: number }>,
    consumos: ConsumoLote[],
    cantidad: number,
  ): void {
    for (const parte of partes) {
      if (parte.lote) parte.lote.disponible = redondear(parte.lote.disponible - parte.cantidad, MILLONESIMAS);
    }
    estado.lotes = estado.lotes.filter((lote) => lote.disponible > 0);
    estado.cantidad = redondear(estado.cantidad - cantidad, MILLONESIMAS);
    estado.valor -= consumos.reduce((total, consumo) => total + consumo.costoTotal, 0);
  }
}
