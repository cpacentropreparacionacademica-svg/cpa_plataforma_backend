import { HttpStatus, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { redondear } from '../../../common/utils/accounting.util';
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
 *
 * Los movimientos manuales siguen la misma regla en la base: inventario.fn_costo_movimiento.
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
      // Un servicio o un bien sin control de existencias nunca entró al inventario: abonar
      // Existencias dejaría esa cuenta con saldo de algo que no existe. Su costo se
      // contabiliza cuando se compra o se paga, no al venderlo.
      return [];
    }

    const estado = existencias ?? (await this.cargarExistencias(manager, bien));
    // Lo que se llevaron en un cobro por revisar sigue en libros, pero ya no está para vender.
    const libres = redondear(estado.cantidad - (estado.apartado ?? 0), MILLONESIMAS);
    if (redondear(libres - cantidad, MILLONESIMAS) < 0) {
      throw new ErrorNegocio(
        HttpStatus.CONFLICT,
        `Stock insuficiente de ${bien.nombre} (SKU ${bien.sku}): se solicitaron ${cantidad} y hay ${Math.max(libres, 0)} disponibles.`,
        { code: 'STOCK_INSUFICIENTE', field: 'cantidad' },
      );
    }

    const porLote = estado.lotes.length > 0 ? this.repartirEnLotes(estado, cantidad) : [{ lote: undefined, cantidad }];
    // Sin lotes no hay capas que ordenar: PEPS y UEPS equivalen al promedio.
    const consumos =
      bien.metodoValuacion === 'PROM' || estado.lotes.length === 0
        ? this.costearPromedio(estado, porLote, cantidad)
        : this.costearPorLote(estado, porLote, cantidad);

    this.descontar(estado, porLote, consumos, cantidad);
    return consumos;
  }

  async cargarExistencias(manager: EntityManager, bien: BienVendible): Promise<Existencias> {
    const direccion = ORDEN_POR_METODO[bien.metodoValuacion];
    const rows = (await manager.query(
      `SELECT id_lote, fecha_compra, costo_unitario, cantidad_disponible, valor_libros
         FROM inventario.v_stock_bien_lote
        WHERE id_bien = $1 AND cantidad_disponible > 0
        ORDER BY fecha_compra ${direccion}, id_lote ${direccion}`,
      [bien.idBien],
    )) as Array<Record<string, unknown>>;

    const lotes = rows.map((row) => ({
      idLote: Number(row.id_lote),
      costoUnitario: Number(row.costo_unitario),
      disponible: Number(row.cantidad_disponible),
      valor: row.valor_libros == null ? undefined : Number(row.valor_libros),
    }));
    const enLotes = redondear(
      lotes.reduce((total, lote) => total + lote.disponible, 0),
      MILLONESIMAS,
    );
    // Un lote con saldo negativo histórico reduce lo que de verdad queda del producto.
    const cantidad = lotes.length > 0 ? Math.min(enLotes, bien.cantidadDisponible) : bien.cantidadDisponible;
    return { lotes, cantidad, valor: this.valorDe(bien, lotes, cantidad), apartado: bien.cantidadApartada };
  }

  /**
   * Lo que queda en libros, que puede ser 0 si entró sin costo. Solo un valor negativo
   * (historial anterior a la migración 040) se reemplaza por el costo de los lotes.
   */
  private valorDe(bien: BienVendible, lotes: LoteDisponible[], cantidad: number): number {
    if (bien.valorTotal !== undefined && bien.valorTotal >= 0 && bien.cantidadDisponible > 0) {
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

  /**
   * PEPS/UEPS: cada lote sale a su costo. La salida que agota un lote se lleva lo que ese
   * lote conserva en libros, y la que agota el producto, todo lo que quede: ni sobran
   * centavos sin mercadería ni sale más valor del que hay.
   */
  private costearPorLote(
    estado: Existencias,
    partes: Array<{ lote?: LoteDisponible; cantidad: number }>,
    cantidadTotal: number,
  ): ConsumoLote[] {
    let restante = redondear(estado.valor, CENTAVOS);
    const agotaProducto = redondear(estado.cantidad - cantidadTotal, MILLONESIMAS) === 0;
    return partes.map(({ lote, cantidad }, indice) => {
      const { idLote, costoUnitario, disponible, valor } = lote as LoteDisponible;
      const antes = redondear(disponible * costoUnitario, CENTAVOS);
      const despues = redondear(redondear(disponible - cantidad, MILLONESIMAS) * costoUnitario, CENTAVOS);
      const enLibros = valor !== undefined && valor >= 0 ? valor : antes;
      const agotaLote = redondear(disponible - cantidad, MILLONESIMAS) === 0;
      const propio = agotaLote ? enLibros : Math.min(redondear(antes - despues, CENTAVOS), enLibros);
      const costoTotal = agotaProducto && indice === partes.length - 1 ? restante : Math.min(propio, restante);
      restante = redondear(restante - costoTotal, CENTAVOS);
      return { idLote, cantidad, costoUnitario, costoTotal };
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
    partes.forEach((parte, indice) => {
      if (!parte.lote) return;
      parte.lote.disponible = redondear(parte.lote.disponible - parte.cantidad, MILLONESIMAS);
      if (parte.lote.valor !== undefined)
        parte.lote.valor = redondear(parte.lote.valor - consumos[indice].costoTotal, CENTAVOS);
    });
    estado.lotes = estado.lotes.filter((lote) => lote.disponible > 0);
    estado.cantidad = redondear(estado.cantidad - cantidad, MILLONESIMAS);
    estado.valor -= consumos.reduce((total, consumo) => total + consumo.costoTotal, 0);
  }
}
