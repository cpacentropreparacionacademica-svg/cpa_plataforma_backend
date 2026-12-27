import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { AsientoMovimiento, toMoneyNumber } from '../../../common/utils/accounting.util';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { AsientoService } from '../../contabilidad/asiento/asiento.service';
import { VentaProductoAsientoService } from '../../contabilidad/venta-producto/venta-producto-asiento.service';
import { VentaProductoValuacionService } from '../../contabilidad/venta-producto/venta-producto-valuacion.service';
import { VentaProductoRepository } from '../../contabilidad/venta-producto/venta-producto.repository';
import type { BienVendible, Existencias, LineaValuada } from '../../contabilidad/venta-producto/venta-producto.types';
import { CuentasCobrosService } from '../cuentas-cobros.service';
import type { LineaReal } from '../declaraciones/asiento-real';
import { conPartidas, elegirSaldoAFavor, juntarSaldos } from '../deudas/saldo-a-favor';
import { CobroPorAsentar, lineasDeCobro } from '../dominio/asiento-cobro';

export interface Llevado {
  bien: BienVendible;
  cantidad: string;
  precio: number;
  importe: number;
}

/** Todo lo que hace falta para asentar un cobro. */
export interface CobroCompleto extends Omit<CobroPorAsentar, 'enDeuda'> {
  productos: Llevado[];
  /** Cuánto se cancela de cada deuda, con su rebaja. */
  deudas: Record<string, string>;
}

/** El único asiento de un cobro: lo que entró, lo que se canceló y lo que salió del inventario. */
@Injectable()
export class CobroAsientoService {
  constructor(
    private readonly asientos: AsientoService,
    private readonly cuentas: CuentasCobrosService,
    private readonly inventario: VentaProductoRepository,
    private readonly valuacion: VentaProductoValuacionService,
    private readonly productos: VentaProductoAsientoService,
  ) {}

  /** Cómo quedaría, sin escribir nada. `null` en la cuenta: falta configurarla. */
  async propuesta(manager: EntityManager, cobro: CobroCompleto, fecha: string): Promise<LineaReal[]> {
    const [{ enDeuda }, cuentas, valuadas] = [
      await elegirSaldoAFavor(manager, cobro.alumno ?? '', fecha, cobro.aFavor),
      await this.cuentas.mapa(manager),
      await this.valuar(manager, cobro.productos),
    ];
    const [persona] = (await manager.query(
      `SELECT CONCAT_WS(' ', nombres, apellidos) AS nombre FROM persona.persona WHERE id_persona = $1`,
      [cobro.alumno],
    )) as Array<{ nombre: string }>;
    const lineas = lineasDeCobro({ ...cobro, enDeuda }).map((linea) => ({
      concepto: linea.concepto,
      cuenta: this.cuentas.describir(cuentas, linea, persona?.nombre ?? null),
      debe: linea.debe,
      haber: linea.haber,
    }));
    const movimientos = await this.productos.deProductos(manager, valuadas);
    const nombres = (await manager.query(
      `SELECT id_cuenta::text AS id, codigo, nombre_cuenta AS nombre FROM contabilidad.cuenta WHERE id_cuenta = ANY ($1::bigint[])`,
      [movimientos.map(({ id_cuenta }) => id_cuenta)],
    )) as Array<{ id: string; codigo: string; nombre: string }>;
    return [
      ...lineas,
      ...movimientos.map(({ id_cuenta, debe, haber }) => {
        const cuenta = nombres.find(({ id }) => id === String(id_cuenta));
        return {
          concepto: 'OTRA' as const,
          cuenta: cuenta ? { codigo: cuenta.codigo, nombre: cuenta.nombre } : null,
          debe: aImporte(Math.round(debe * 100)),
          haber: aImporte(Math.round(haber * 100)),
        };
      }),
    ];
  }

  /** Con el alumno y los productos bloqueados, y el cobro como documento en curso. */
  async crear(
    manager: EntityManager,
    cobro: CobroCompleto,
    { numero, fecha, idPersona }: { numero: string; fecha: string; idPersona: string },
  ): Promise<string> {
    const saldo = await elegirSaldoAFavor(manager, cobro.alumno ?? '', fecha, cobro.aFavor);
    const valuadas = await this.valuar(manager, cobro.productos);
    const movimientos: AsientoMovimiento[] = [
      ...(await this.cuentas.movimientos(manager, lineasDeCobro({ ...cobro, enDeuda: saldo.enDeuda }))),
      ...(await this.productos.deProductos(manager, valuadas)),
    ];
    const soloDeuda = !(cobro.efectivo + cobro.qr + cobro.aFavor);
    const partidas = juntarSaldos([saldo, { cobradas: cobro.deudas, aFavor: {}, enDeuda: 0 }]);
    await manager.query(`SELECT set_config('cpa.paquete_motor', 'si', true)`);
    const { transaccion } = await conPartidas(manager, partidas, () =>
      this.asientos.crear(
        manager,
        {
          tipo_transaccion: 'GENERAL',
          sub_tipo_transaccion: 'COBRO_CAJA',
          fecha_transaccion: fecha,
          glosa: `${numero} · ${soloDeuda ? 'Queda debiendo' : 'Cobro en caja'}`,
          id_cliente: cobro.alumno,
        },
        movimientos,
        idPersona,
      ),
    );
    await manager.query(`SELECT set_config('cpa.paquete_motor', '', true)`);
    const idTransaccion = Number(transaccion.id_transaccion);
    for (const linea of valuadas) {
      for (const consumo of linea.consumos) {
        await this.inventario.insertMovimientoInventario(manager, idTransaccion, linea, consumo, { fecha }, idPersona);
      }
    }
    return String(idTransaccion);
  }

  /** Lo que ese cobro apartó es suyo: aquí solo se comprueba que las existencias alcancen. */
  private async valuar(manager: EntityManager, productos: Llevado[]): Promise<LineaValuada[]> {
    const existencias = new Map<number, Existencias>();
    const lineas: LineaValuada[] = [];
    for (const [index, { bien, cantidad, precio, importe }] of productos.entries()) {
      if (bien.controlaInventario && !existencias.has(bien.idBien)) {
        existencias.set(bien.idBien, await this.valuacion.cargarExistencias(manager, bien));
      }
      const consumos = await this.valuacion.resolverConsumos(
        manager,
        bien,
        Number(cantidad),
        existencias.get(bien.idBien),
      );
      lineas.push({
        item: {
          ...{ idBien: bien.idBien, cantidad: Number(cantidad), precioUnitario: precio / 100 },
          ...{ porcentajeDescuento: 0, montoDescuento: 0 },
        },
        bien,
        numeroLinea: index + 1,
        montoSubtotal: importe / 100,
        montoDescuento: 0,
        montoTotal: importe / 100,
        costoTotal: toMoneyNumber(consumos.reduce((total, consumo) => total + consumo.costoTotal, 0)),
        consumos,
      });
    }
    return lineas;
  }
}

/** Cuánto se cancela de cada deuda. */
export function deudasDe(renglones: Array<{ id_partida?: string | null; importe: number; rebajado: number }>) {
  const deudas: Record<string, string> = {};
  for (const { id_partida, importe, rebajado } of renglones) {
    if (!id_partida) continue;
    deudas[id_partida] = aImporte(aCentavos(deudas[id_partida]) + importe + rebajado);
  }
  return deudas;
}
