import { etiquetaCampo } from '../../common/utils/database-error-mensajes';
import { HttpStatus, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../common/idempotencia/idempotencia.service';
import {
  AsientoMovimiento,
  buscarCuentaOperativa,
  redondear,
  toMoneyNumber,
  toOptionalPositiveInt,
  toOptionalString,
} from '../../common/utils/accounting.util';
import { exigirFechaContable, hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { AsientoService } from '../contabilidad/asiento/asiento.service';

type Fila = Record<string, unknown>;

/** Cada concepto pagado y la configuración que dice a qué gasto se carga. */
const CONCEPTOS = [
  ['haber_basico_pagado', 'GASTO_SUELDOS', 'haber básico'],
  ['comisiones_totales_pagadas', 'GASTO_COMISIONES_PERSONAL', 'comisiones'],
  ['aguinaldos_totales_pagados', 'GASTO_AGUINALDO', 'aguinaldo'],
  ['indemnizacion_total_pagada', 'GASTO_INDEMNIZACION', 'indemnización'],
  ['otros_cargos_pagados', 'GASTO_OTROS_PERSONAL', 'otros cargos'],
] as const;

const CUENTA_POR_MEDIO: Record<string, string> = {
  EFECTIVO: 'CANAL_COBRO_EFECTIVO',
  TRANSFERENCIA: 'CANAL_PAGO_TRANSFERENCIA',
};

interface PagoNormalizado {
  idEmpleado: number;
  fechaPago: string;
  anio: number;
  mes: number;
  medioPago: string;
  importes: Record<string, number>;
  total: number;
  descripcionOtros?: string;
  notas?: string;
  /** Pagos vigentes de ese mes que veía quien paga. Sin dato no se compara. */
  pagosVistos?: number;
}

/**
 * Pago al personal: guarda a quién, de qué mes y por qué medio se pagó, y registra su
 * asiento (gasto contra caja o banco) en la misma transacción.
 *
 * Se corrige revirtiendo su asiento, que además deja el pago como ANULADO.
 */
@Injectable()
export class PagoEmpleadoService {
  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly asientos: AsientoService,
  ) {}

  async registrar(payload: Fila, solicitud?: SolicitudIdempotente) {
    const pago = this.normalizar(payload ?? {});
    // Lo que la pantalla tenía a la vista no es lo que se paga: al recargar ya ve este pago, y sigue siendo el mismo envío.
    const loMismo = { ...(payload ?? {}), pagos_vistos: undefined };
    const data = await this.idempotencia.ejecutar('empleado-pago.registrar', solicitud, loMismo, (manager) =>
      this.procesar(manager, pago, solicitud?.idUsuario),
    );
    return { success: true, message: `Pago registrado por Bs ${pago.total.toFixed(2)} con su asiento contable.`, data };
  }

  private async procesar(manager: EntityManager, pago: PagoNormalizado, authUserId?: string) {
    const [empleado] = (await manager.query(
      `SELECT e.id_empleado, trim(concat_ws(' ', p.nombres, p.apellidos)) AS nombre
         FROM administracion.empleado e JOIN persona.persona p ON p.id_persona = e.id_persona
        WHERE e.id_empleado = $1 FOR NO KEY UPDATE OF e`,
      [pago.idEmpleado],
    )) as Fila[];
    if (!empleado) {
      throw new ErrorNegocio(HttpStatus.UNPROCESSABLE_ENTITY, 'El empleado elegido no existe.', {
        code: 'REFERENCIA_INEXISTENTE',
        field: 'id_empleado',
      });
    }

    await this.exigirPagosVistos(manager, pago, String(empleado.nombre));
    const movimientos = await this.construirMovimientos(manager, pago);
    const [creado] = (await manager.query(
      `INSERT INTO administracion.empleado_registro_pago
         (id_empleado, fecha_pago, anio, mes, medio_pago, haber_basico_pagado, comisiones_totales_pagadas,
          aguinaldos_totales_pagados, indemnizacion_total_pagada, otros_cargos_pagados,
          descripcion_otros_cargos_pagados, notas_pago, id_usuario_creador)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id_pago`,
      [
        pago.idEmpleado,
        pago.fechaPago,
        pago.anio,
        pago.mes,
        pago.medioPago,
        ...CONCEPTOS.map(([columna]) => pago.importes[columna]),
        pago.descripcionOtros ?? null,
        pago.notas ?? null,
        authUserId ?? null,
      ],
    )) as Fila[];

    const asiento = await this.asientos.crear(
      manager,
      {
        tipo_transaccion: 'GENERAL',
        sub_tipo_transaccion: 'PAGO_EMPLEADO',
        fecha_transaccion: pago.fechaPago,
        glosa: `Pago a ${empleado.nombre} - ${pago.anio}-${String(pago.mes).padStart(2, '0')}`.slice(0, 300),
        id_empleado: pago.idEmpleado,
        id_empleado_pago: creado.id_pago,
      },
      movimientos,
      authUserId,
    );

    const [filas] = (await manager.query(
      `UPDATE administracion.empleado_registro_pago SET id_transaccion = $2 WHERE id_pago = $1 RETURNING *`,
      [creado.id_pago, asiento.transaccion.id_transaccion],
    )) as [Fila[], number];
    return { pago: filas[0], ...asiento, monto_total: pago.total };
  }

  /**
   * Quien paga dice cuántos pagos de ese mes tenía a la vista. Si hay otro, alguien más pagó entre tanto y debe
   * verlo antes de pagar otra vez. El empleado ya está bloqueado: dos pagos a la vez se miran de a uno.
   */
  private async exigirPagosVistos(manager: EntityManager, pago: PagoNormalizado, nombre: string): Promise<void> {
    if (pago.pagosVistos === undefined) return;
    const [{ pagos }] = (await manager.query(
      `SELECT count(*)::int AS pagos FROM administracion.empleado_registro_pago
        WHERE id_empleado = $1 AND anio = $2 AND mes = $3 AND estado_pago <> 'ANULADO'`,
      [pago.idEmpleado, pago.anio, pago.mes],
    )) as Array<{ pagos: number }>;
    if (pagos === pago.pagosVistos) return;
    throw new ErrorNegocio(
      HttpStatus.CONFLICT,
      `Mientras llenabas esto cambiaron los pagos de ${nombre} de ese mes. Revísalos antes de pagar.`,
      { code: 'PAGOS_CAMBIARON', field: 'mes' },
    );
  }

  private async construirMovimientos(manager: EntityManager, pago: PagoNormalizado): Promise<AsientoMovimiento[]> {
    const porCuenta = new Map<number, number>();
    for (const [columna, configuracion, nombre] of CONCEPTOS) {
      const importe = pago.importes[columna];
      if (importe <= 0) continue;
      const cuenta = await this.cuenta(manager, configuracion, columna, nombre);
      porCuenta.set(cuenta, redondear((porCuenta.get(cuenta) ?? 0) + importe));
    }
    const salida = await this.cuenta(manager, CUENTA_POR_MEDIO[pago.medioPago], 'medio_pago', pago.medioPago);
    return [
      ...[...porCuenta].map(([id_cuenta, debe]) => ({ id_cuenta, debe, haber: 0 })),
      { id_cuenta: salida, debe: 0, haber: pago.total },
    ];
  }

  private async cuenta(manager: EntityManager, configuracion: string, campo: string, nombre: string) {
    const id = await buscarCuentaOperativa(manager, configuracion);
    if (id) return id;
    throw new ErrorNegocio(
      HttpStatus.UNPROCESSABLE_ENTITY,
      `Falta definir la cuenta contable para ${nombre}. El contador debe configurar ${configuracion} en Cuentas operativas.`,
      { code: 'REGLA_NO_CUMPLIDA', field: campo },
    );
  }

  private normalizar(payload: Fila): PagoNormalizado {
    const idEmpleado = toOptionalPositiveInt(payload.id_empleado);
    if (!idEmpleado) throw this.falta('id_empleado', 'Elige a qué empleado se le paga.');

    const fechaPago = toOptionalString(payload.fecha_pago) ? exigirFechaContable(payload.fecha_pago, 'fecha_pago') : hoyLaPaz();
    const anio = this.entero(payload.anio, 'anio', Number(fechaPago.slice(0, 4)), 2000, 2200);
    const mes = this.entero(payload.mes, 'mes', Number(fechaPago.slice(5, 7)), 1, 12);

    const medioPago = (toOptionalString(payload.medio_pago) ?? '').toUpperCase();
    if (!medioPago) throw this.falta('medio_pago', 'Indica si el pago fue en efectivo o por transferencia.');
    if (!Object.prototype.hasOwnProperty.call(CUENTA_POR_MEDIO, medioPago)) {
      throw new ErrorNegocio(HttpStatus.UNPROCESSABLE_ENTITY, 'El medio de pago debe ser EFECTIVO o TRANSFERENCIA.', {
        code: 'OPCION_NO_VALIDA',
        field: 'medio_pago',
      });
    }

    const importes: Record<string, number> = {};
    for (const [columna, , nombre] of CONCEPTOS) {
      importes[columna] = toMoneyNumber(payload[columna] || 0);
      if (importes[columna] < 0) {
        throw new ErrorNegocio(HttpStatus.BAD_REQUEST, `El importe de ${nombre} no puede ser negativo.`, {
          code: 'DATO_INVALIDO',
          field: columna,
        });
      }
    }
    const total = redondear(Object.values(importes).reduce((suma, importe) => suma + importe, 0));
    if (total <= 0) throw this.falta('haber_basico_pagado', 'El pago debe tener al menos un importe mayor que cero.');

    const descripcionOtros = toOptionalString(payload.descripcion_otros_cargos_pagados);
    if (importes.otros_cargos_pagados > 0 && !descripcionOtros) {
      throw this.falta('descripcion_otros_cargos_pagados', 'Describe a qué corresponden los otros cargos.');
    }
    return {
      idEmpleado,
      fechaPago,
      anio,
      mes,
      medioPago,
      importes,
      total,
      descripcionOtros,
      notas: toOptionalString(payload.notas_pago),
      pagosVistos:
        payload.pagos_vistos === undefined ? undefined : this.entero(payload.pagos_vistos, 'pagos_vistos', 0, 0, 1000),
    };
  }

  private entero(valor: unknown, campo: string, porDefecto: number, minimo: number, maximo: number): number {
    if (valor === undefined || valor === null || valor === '') return porDefecto;
    const numero = Number(valor);
    if (Number.isInteger(numero) && numero >= minimo && numero <= maximo) return numero;
    throw new ErrorNegocio(HttpStatus.BAD_REQUEST, `El valor de ${etiquetaCampo(campo)} debe estar entre ${minimo} y ${maximo}.`, {
      code: 'DATO_INVALIDO',
      field: campo,
    });
  }

  private falta(field: string, message: string): ErrorNegocio {
    return new ErrorNegocio(HttpStatus.BAD_REQUEST, message, { code: 'DATO_OBLIGATORIO', field });
  }
}
