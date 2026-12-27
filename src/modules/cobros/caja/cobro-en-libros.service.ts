import { HttpException, Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';
import { aCentavos } from '../../agenda/dominio/dinero';
import { VentaProductoRepository } from '../../contabilidad/venta-producto/venta-producto.repository';
import { asientosReales, AsientoVisto, LineaReal, sumaDebe } from '../declaraciones/asiento-real';
import { PagoQr, PagosQrService } from '../pagos-qr/pagos-qr.service';
import { enBanco, qrSinBanco } from '../por-revisar/en-banco';
import { CobroAsientoService, CobroCompleto, deudasDe } from './cobro-asiento.service';
import { CobroFila, CobroLectura, RebajaDelCobro } from './cobro.lectura';
import { conDocumento } from './documento-en-curso';
import type { SesionCobros } from './sesion-cobros';

/** Lo que mira contabilidad de un cobro ya guardado: si su QR está en el banco y qué asiento le toca. */
@Injectable()
export class CobroEnLibrosService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly lectura: CobroLectura,
    private readonly asiento: CobroAsientoService,
    private readonly inventario: VentaProductoRepository,
    private readonly pagosQr: PagosQrService,
  ) {}

  /** El recibo con lo que hace falta para dar el check. */
  uno(sesion: SesionCobros, id: string) {
    return this.dataSource.transaction(async (manager) => {
      const recibo = await this.lectura.recibo(manager, { ...sesion, veTodos: true }, id);
      const fila = await this.lectura.fila(manager, id);
      const en_banco = await this.enBanco(manager, fila);
      return {
        ...recibo,
        acciones: recibo.acciones.filter((accion) => accion !== 'REVISAR' || en_banco !== false),
        en_banco,
        qr_compartido: await this.compartido(manager, fila),
        asiento: await this.asientoDe(manager, fila),
      };
    });
  }

  async exigirEnBanco(manager: EntityManager, fila: CobroFila): Promise<void> {
    if ((await this.enBanco(manager, fila)) === false) throw qrSinBanco(fila.numero, [fila.referencia_qr ?? '']);
  }

  /** Lo guardado, como lo necesita su asiento, y las rebajas que entran con él. */
  async completo(
    manager: EntityManager,
    fila: CobroFila,
    recibido: number,
  ): Promise<{ cobro: CobroCompleto; rebajas: RebajaDelCobro[] }> {
    const rebajas = fila.rebajas.filter(({ estado }) => estado === 'POR_REVISAR');
    const sumar = (filas: RebajaDelCobro[]) => filas.reduce((suma, { importe }) => suma + aCentavos(importe), 0);
    const renglones = fila.renglones.map(({ tipo, clase, importe, debe, id_partida }) => ({
      ...{ tipo, clase, id_partida, importe: aCentavos(importe), debe: aCentavos(debe) },
      rebajado: id_partida ? sumar(rebajas.filter((rebaja) => rebaja.id_partida === id_partida)) : 0,
    }));
    return {
      rebajas,
      cobro: {
        ...{ alumno: fila.alumno?.id ?? null, recibido, efectivo: aCentavos(fila.efectivo), qr: aCentavos(fila.qr) },
        ...{ aFavor: aCentavos(fila.saldo_a_favor), queda: aCentavos(fila.queda_a_favor), rebajas: sumar(rebajas) },
        ...{ renglones, productos: await this.productos(manager, fila), deudas: deudasDe(renglones) },
      },
    };
  }

  /** El pago por QR entero con todo lo que cubre, si no es solo de este cobro. */
  private async compartido(manager: EntityManager, { referencia_qr }: CobroFila): Promise<PagoQr | null> {
    if (!referencia_qr) return null;
    const [pago] = (await this.pagosQr.de(manager, [referencia_qr])).values();
    return pago && pago.partes.length > 1 ? pago : null;
  }

  private async enBanco(manager: EntityManager, { fecha, qr, referencia_qr }: CobroFila): Promise<boolean | null> {
    const referencias = aCentavos(qr) > 0 && referencia_qr ? [referencia_qr] : [];
    return (await enBanco(manager, [{ fecha, referencias }]))[0];
  }

  /** El registrado, si ya tuvo el check; antes, el que saldría si llega todo lo declarado. */
  private async asientoDe(manager: EntityManager, fila: CobroFila): Promise<AsientoVisto | null> {
    const ver = (definitivo: boolean, lineas: LineaReal[]) => ({
      ...{ definitivo, fecha: fila.fecha_contable ?? fila.fecha, contado: definitivo, lineas, total: sumaDebe(lineas) },
    });
    if (fila.id_asiento) {
      return ver(true, (await asientosReales(manager, [fila.id_asiento])).get(fila.id_asiento) ?? []);
    }
    if (fila.estado === 'ANULADO') return null;
    try {
      const { cobro } = await this.completo(manager, fila, aCentavos(fila.efectivo));
      return ver(
        false,
        await conDocumento(manager, fila.numero, () => this.asiento.propuesta(manager, cobro, fila.fecha)),
      );
    } catch (error) {
      // Si hoy no se podría asentar, el recibo se ve igual; el porqué lo dice el check.
      if (error instanceof HttpException) return null;
      throw error;
    }
  }

  private async productos(manager: EntityManager, { renglones }: CobroFila) {
    const vendidos = renglones.filter(({ id_bien }) => id_bien);
    if (!vendidos.length) return [];
    const bienes = await this.inventario.cargarBienes(manager, [...new Set(vendidos.map((r) => Number(r.id_bien)))]);
    return vendidos.flatMap(({ id_bien, cantidad, precio, importe }) => {
      const bien = bienes.get(Number(id_bien));
      // Lo apartado incluye lo de este cobro: aquí se entrega.
      if (!bien || !cantidad) return [];
      return [
        { bien: { ...bien, cantidadApartada: 0 }, cantidad, precio: aCentavos(precio), importe: aCentavos(importe) },
      ];
    });
  }
}
