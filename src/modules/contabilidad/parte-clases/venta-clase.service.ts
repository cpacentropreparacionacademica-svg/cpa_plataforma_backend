import { BadRequestException, HttpStatus, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { conIndice, ErrorNegocio } from '../../../common/errors/error-negocio';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import {
  AsientoMovimiento,
  assertBalanced,
  insertMovimiento,
  redondear,
  resolveCuentaOperativaId,
  sumMovimientos,
  toMoneyNumber,
  toOptionalPositiveInt,
} from '../../../common/utils/accounting.util';
import { toHttpDatabaseException } from '../../../common/utils/database-error.util';
import { AsientoService } from '../asiento/asiento.service';
import { CuentasEstudianteService } from './cuentas-estudiante.service';
import { VentaClaseNormalizer } from './venta-clase.normalizer';
import { VentaClaseRepository } from './venta-clase.repository';
import { PagosClase, VentaClaseBody, VentaClaseItem } from './venta-clase.types';

type Fila = Record<string, unknown>;

const CUENTA_INGRESO = ['INGRESO_CLASE_POR_HORA', '4.1.01.001', 'cuenta de ingreso por clases por hora'] as const;
const CUENTA_EFECTIVO = ['CANAL_COBRO_EFECTIVO', '1.1.01.001', 'cuenta de caja efectivo'] as const;
const CUENTA_QR = ['CANAL_COBRO_QR', '1.1.01.013', 'cuenta de QR / pagos móviles'] as const;

/**
 * Parte de clases pasadas: por cada fila crea (o vincula) la clase, la venta, su detalle
 * y el asiento. Todas las filas de un envío entran juntas o no entra ninguna.
 *
 * Las cuentas contables las decide el sistema por configuración; las que envíe el cliente
 * se ignoran.
 */
@Injectable()
export class VentaClaseService {
  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly normalizer: VentaClaseNormalizer,
    private readonly repository: VentaClaseRepository,
    private readonly cuentas: CuentasEstudianteService,
    private readonly asientos: AsientoService,
  ) {}

  async registrar(payload: VentaClaseBody, solicitud?: SolicitudIdempotente) {
    const [item] = this.normalizer.normalize(payload, false);
    const data = await this.idempotencia.ejecutar('venta-clase.registrar', solicitud, payload, async (manager) => {
      await this.cuentas.prepararLote(manager, [item]);
      return this.procesar(manager, item, 1, solicitud?.idUsuario);
    });
    return { success: true, message: 'Venta de clase registrada correctamente con detalle y asiento contable.', data };
  }

  async registrarLote(payload: VentaClaseBody, solicitud?: SolicitudIdempotente) {
    const items = this.normalizer.normalize(payload, true);
    const data = await this.idempotencia.ejecutar(
      'venta-clase.registrar-batch',
      solicitud,
      payload,
      async (manager) => {
        await this.cuentas.prepararLote(manager, items);
        const registros: Fila[] = [];
        for (let index = 0; index < items.length; index += 1) {
          try {
            registros.push(await this.procesar(manager, items[index], index + 1, solicitud?.idUsuario));
          } catch (error) {
            throw conIndice(toHttpDatabaseException(error) ?? error, index);
          }
        }
        const total = registros.reduce((suma, registro) => suma + toMoneyNumber(registro.monto_total), 0);
        return { registros, count: registros.length, monto_total: redondear(total) };
      },
    );
    return {
      success: true,
      message: `${data.count} venta(s) de clase registradas correctamente con detalle y asiento contable.`,
      data,
    };
  }

  private async procesar(manager: EntityManager, fila: VentaClaseItem, numeroLinea: number, authUserId?: string) {
    const warnings: string[] = [];
    if ((fila.montoCxc > 0 || fila.montoPaquete > 0) && !fila.idEstudiante && !fila.idClasePorHora) {
      throw new BadRequestException(
        'La cuenta por cobrar o el paquete requieren id_estudiante: no se usa una cuenta genérica.',
      );
    }

    const clase = await this.asegurarClase(manager, fila, authUserId);
    const idClasePorHora = Number(clase.id_clase);
    // Una clase vinculada ya sabe de quién es.
    const item = { ...fila, idEstudiante: fila.idEstudiante ?? toOptionalPositiveInt(clase.id_estudiante) };
    const idCuentaIngreso = await resolveCuentaOperativaId(manager, ...CUENTA_INGRESO);

    const transaccion = await this.asientos.insertarCabecera(
      manager,
      {
        tipo_transaccion: 'VENTA',
        fecha_transaccion: item.fecha,
        sub_tipo_transaccion: 'VENTA_CLASE_PASADA',
        glosa: this.construirGlosa(item),
        id_clase_por_hora: idClasePorHora,
        id_producto_educativo: item.idProductoEducativo,
        id_curso_version: item.idCursoVersion,
        id_sucursal: item.idSucursal,
        id_tienda: item.idTienda,
        id_cliente: item.idEstudiante,
      },
      authUserId,
    );
    const idTransaccion = Number(transaccion.id_transaccion);

    const detalle = await this.repository.insertDetalleVentaClase(
      manager,
      idTransaccion,
      numeroLinea,
      item,
      idCuentaIngreso,
      idClasePorHora,
      authUserId,
    );
    const total = toMoneyNumber(detalle.monto_total);
    if (total <= 0) {
      throw new ErrorNegocio(
        HttpStatus.UNPROCESSABLE_ENTITY,
        `La fila ${numeroLinea} queda en 0 después del descuento: no hay nada que cobrar ni que contabilizar.`,
        { code: 'REGLA_NO_CUMPLIDA', field: 'monto_descuento' },
      );
    }
    const pagos = this.resolverPagos(item, total, numeroLinea, warnings);

    const venta = await this.repository.insertTransaccionVenta(
      manager,
      idTransaccion,
      item,
      detalle,
      { idClasePorHora, ...pagos },
      authUserId,
    );

    const movimientos = await this.construirAsiento(manager, item, pagos, idCuentaIngreso, total);
    const creados: Fila[] = [];
    for (const movimiento of movimientos) {
      creados.push(await insertMovimiento(manager, idTransaccion, movimiento, authUserId));
    }

    const registro = await this.repository.insertVentaClaseRegistro(
      manager,
      item,
      {
        idClasePorHora,
        idTransaccion,
        idDetalleVenta: Number(detalle.id_detalle_venta),
        ...pagos,
        montoTotal: total,
        warnings,
      },
      authUserId,
    );

    return {
      venta_clase_registro: registro,
      clase_por_hora: clase,
      transaccion,
      transaccion_venta: venta,
      detalle_venta: detalle,
      movimientos: creados,
      totales: sumMovimientos(creados),
      monto_total: total,
      monto_subtotal: toMoneyNumber(detalle.monto_subtotal),
      monto_impuesto: toMoneyNumber(detalle.monto_impuesto),
      warnings,
    };
  }

  private async asegurarClase(manager: EntityManager, item: VentaClaseItem, authUserId?: string): Promise<Fila> {
    if (item.idClasePorHora) {
      const clase = await this.repository.buscarClase(manager, item.idClasePorHora);
      if (!clase) throw new BadRequestException(`No existe id_clase_por_hora=${item.idClasePorHora}.`);
      if (clase.estado_operativo === 'ANULADA') {
        throw new ErrorNegocio(
          HttpStatus.CONFLICT,
          `La clase ${item.idClasePorHora} está anulada y no se puede cobrar.`,
          {
            code: 'CONFLICTO',
            field: 'id_clase_por_hora',
          },
        );
      }
      return clase;
    }

    const faltantes = Object.entries({
      id_aula: item.idAula,
      id_estudiante: item.idEstudiante,
      id_tutor: item.idTutor,
      id_materia_tree: item.idMateriaTree,
      hora_ingreso: item.horaIngreso,
      hora_salida: item.horaSalida,
      motivo_clase: item.motivoClase,
    })
      .filter(([, valor]) => !valor)
      .map(([campo]) => campo);

    if (faltantes.length > 0) {
      throw new ErrorNegocio(
        HttpStatus.BAD_REQUEST,
        `Para registrar parte de clases pasadas se debe crear o vincular la clase. Faltan datos obligatorios: ${faltantes.join(', ')}.`,
        { code: 'DATO_OBLIGATORIO', fields: faltantes },
      );
    }
    return this.repository.insertClaseCerrada(manager, item, authUserId);
  }

  private resolverPagos(item: VentaClaseItem, total: number, numeroLinea: number, warnings: string[]): PagosClase {
    const pagos: PagosClase = {
      montoEfectivo: item.montoEfectivo,
      montoQr: item.montoQr,
      montoCxc: item.montoCxc,
      montoPaquete: item.montoPaquete,
    };
    let declarado = redondear(pagos.montoEfectivo + pagos.montoQr + pagos.montoCxc + pagos.montoPaquete);
    if (declarado === 0) {
      pagos.montoCxc = total;
      declarado = total;
      warnings.push('No se recibió forma de pago; se registró automáticamente como cuenta por cobrar.');
    }
    if (Math.abs(declarado - total) > 0.009) {
      throw new BadRequestException(
        `La fila ${numeroLinea} no cuadra: formas de pago=${declarado}, total venta=${total}.`,
      );
    }
    return pagos;
  }

  private async construirAsiento(
    manager: EntityManager,
    item: VentaClaseItem,
    pagos: PagosClase,
    idCuentaIngreso: number,
    total: number,
  ): Promise<AsientoMovimiento[]> {
    const movimientos: AsientoMovimiento[] = [];
    const debitar = (id_cuenta: number, debe: number) => movimientos.push({ id_cuenta, debe, haber: 0 });

    if (pagos.montoEfectivo > 0) {
      debitar(await resolveCuentaOperativaId(manager, ...CUENTA_EFECTIVO), pagos.montoEfectivo);
    }
    if (pagos.montoQr > 0) debitar(await resolveCuentaOperativaId(manager, ...CUENTA_QR), pagos.montoQr);
    if (pagos.montoCxc > 0) {
      const cuenta = await this.cuentas.resolver(
        manager,
        item.idEstudiante,
        'ESTUDIANTE_CXC',
        'cuenta por cobrar del estudiante',
      );
      debitar(cuenta, pagos.montoCxc);
    }
    if (pagos.montoPaquete > 0) {
      const cuenta = await this.cuentas.resolver(
        manager,
        item.idEstudiante,
        'ESTUDIANTE_PAQUETE_DIFERIDO',
        'cuenta de paquete/ingreso diferido del estudiante',
      );
      await this.cuentas.exigirSaldoPaquete(manager, Number(item.idEstudiante), cuenta, pagos.montoPaquete);
      debitar(cuenta, pagos.montoPaquete);
    }
    if (total > 0) movimientos.push({ id_cuenta: idCuentaIngreso, debe: 0, haber: total });
    assertBalanced(movimientos);
    return movimientos;
  }

  private construirGlosa(item: VentaClaseItem): string {
    const estudiante =
      item.estudianteTexto || (item.idEstudiante ? `estudiante ${item.idEstudiante}` : 'estudiante no identificado');
    return `Venta clase pasada - ${estudiante} - ${item.materiaTexto || item.motivoClase || 'Clase pasada'}`.slice(
      0,
      300,
    );
  }
}
