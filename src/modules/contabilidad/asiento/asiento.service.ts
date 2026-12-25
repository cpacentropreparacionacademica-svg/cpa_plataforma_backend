import { BadRequestException, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { conIndice } from '../../../common/errors/error-negocio';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import {
  AsientoMovimiento,
  assertBalanced,
  insertMovimiento,
  sumMovimientos,
  toMoneyNumber,
} from '../../../common/utils/accounting.util';
import { exigirFechaContable, hoyLaPaz } from '../../../common/utils/fecha-negocio.util';
import { COLUMNAS_CABECERA, COLUMNAS_REVERSION, Fila } from './asiento.types';

/** Registro de asientos: cabecera y movimientos nacen juntos y cuadrados, o no nacen. */
@Injectable()
export class AsientoService {
  constructor(private readonly idempotencia: IdempotenciaService) {}

  async registrar(payload: Fila, solicitud?: SolicitudIdempotente) {
    const cabecera = this.normalizarCabecera(payload?.transaccion);
    const movimientos = this.normalizarMovimientos(payload?.movimientos);
    assertBalanced(movimientos);

    const data = await this.idempotencia.ejecutar('asiento.registrar', solicitud, payload, (manager) =>
      this.crear(manager, cabecera, movimientos, solicitud?.idUsuario),
    );

    return {
      success: true,
      message: 'Transacción registrada correctamente con movimientos de cuenta en batch.',
      data,
    };
  }

  /** Inserta un asiento completo dentro de la transacción de quien llama. */
  async crear(manager: EntityManager, cabecera: Fila, movimientos: AsientoMovimiento[], authUserId?: string) {
    assertBalanced(movimientos);
    const transaccion = await this.insertarCabecera(manager, cabecera, authUserId);
    const creados: Fila[] = [];
    for (const movimiento of movimientos) {
      creados.push(await insertMovimiento(manager, Number(transaccion.id_transaccion), movimiento, authUserId));
    }
    return { transaccion, movimientos: creados, totales: sumMovimientos(creados) };
  }

  async insertarCabecera(manager: EntityManager, cabecera: Fila, authUserId?: string): Promise<Fila> {
    const data: Fila = { ...cabecera, fecha_transaccion: cabecera.fecha_transaccion || hoyLaPaz() };
    if (authUserId) data.id_usuario_creador = authUserId;

    const permitidas = [...COLUMNAS_CABECERA, ...COLUMNAS_REVERSION, 'id_usuario_creador'];
    const campos = permitidas.filter((columna) => data[columna] !== undefined && data[columna] !== null);
    const filas = (await manager.query(
      `INSERT INTO contabilidad.transaccion (${campos.map((campo) => `"${campo}"`).join(', ')})
       VALUES (${campos.map((_, index) => `$${index + 1}`).join(', ')}) RETURNING *`,
      campos.map((campo) => data[campo]),
    )) as Fila[];
    return filas[0];
  }

  private normalizarCabecera(payload: unknown): Fila {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new BadRequestException('El campo transaccion debe ser un objeto JSON.');
    }
    const origen = payload as Fila;
    if (!origen.tipo_transaccion) {
      throw new BadRequestException('transaccion.tipo_transaccion es obligatorio.');
    }

    const cabecera: Fila = {};
    for (const columna of COLUMNAS_CABECERA) {
      const valor = origen[columna];
      if (valor === undefined || valor === null || (typeof valor === 'string' && valor.trim() === '')) continue;
      cabecera[columna] = valor;
    }
    if (cabecera.fecha_transaccion) {
      cabecera.fecha_transaccion = exigirFechaContable(cabecera.fecha_transaccion, 'fecha_transaccion');
    }
    return cabecera;
  }

  private normalizarMovimientos(payload: unknown): AsientoMovimiento[] {
    if (!Array.isArray(payload) || payload.length < 2) {
      throw new BadRequestException('movimientos debe contener al menos dos movimientos de cuenta.');
    }
    if (payload.length > 500) {
      throw new BadRequestException('movimientos no puede superar 500 registros por transacción.');
    }

    return payload.map((movimiento, index) => {
      try {
        return this.normalizarMovimiento(movimiento, index);
      } catch (error) {
        throw conIndice(error, index);
      }
    });
  }

  private normalizarMovimiento(movimiento: Fila, index: number): AsientoMovimiento {
    if (!movimiento || typeof movimiento !== 'object' || Array.isArray(movimiento)) {
      throw new BadRequestException(`El movimiento ${index + 1} debe ser un objeto JSON.`);
    }
    const idCuenta = Number(movimiento.id_cuenta);
    const debe = toMoneyNumber(movimiento.debe);
    const haber = toMoneyNumber(movimiento.haber);

    if (!Number.isSafeInteger(idCuenta) || idCuenta <= 0) {
      throw new BadRequestException(`movimientos[${index}].id_cuenta debe ser un entero positivo.`);
    }
    if (debe < 0 || haber < 0) {
      throw new BadRequestException(`movimientos[${index}] no puede tener debe/haber negativos.`);
    }
    if (debe === 0 && haber === 0) {
      throw new BadRequestException(`movimientos[${index}] debe tener importe en debe o haber.`);
    }
    if (debe > 0 && haber > 0) {
      throw new BadRequestException(`movimientos[${index}] no puede tener importe en debe y haber al mismo tiempo.`);
    }
    return { id_cuenta: idCuenta, debe, haber };
  }
}
