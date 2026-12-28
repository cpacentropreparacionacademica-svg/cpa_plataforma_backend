import { BadRequestException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../../common/errors/error-negocio';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { sumMovimientos, toMoneyNumber, toOptionalString } from '../../../common/utils/accounting.util';
import { exigirFechaContable, hoyLaPaz } from '../../../common/utils/fecha-negocio.util';
import { AnulacionRepository } from './anulacion.repository';
import { AsientoService } from './asiento.service';
import { AnularBody, COLUMNAS_CABECERA, Fila } from './asiento.types';

/** Lo que resultó de anular un asiento. */
export interface Anulado {
  idReversion: string;
  fecha: string;
  motivo: string;
  idPersona: string;
  /** De dónde sale el efectivo, como lo pidió quien anula. */
  salida?: Pick<AnularBody, 'caja' | 'fuera_de_caja' | 'qr_a_favor'>;
}

/** Otro módulo que debe deshacer lo suyo cuando se revierte uno de sus asientos. */
export interface GanchoAnulacion {
  /** Con la transacción abierta y antes de bloquear el asiento: toma sus bloqueos o lo impide. */
  antes(manager: EntityManager, idTransaccion: string, idPersona?: string): Promise<void>;
  despues(manager: EntityManager, idTransaccion: string, anulado: Anulado): Promise<void>;
}

/**
 * Corrección de documentos contabilizados.
 *
 * Lo contabilizado no se edita: se anula con un documento inverso que deshace TODO lo que
 * hizo el original (asiento, inventario, venta, clase, pago) en una sola transacción. Da
 * igual por qué ruta se pida: revertir el asiento de una venta anula la venta completa.
 */
@Injectable()
export class AnulacionService {
  private readonly ganchos: GanchoAnulacion[] = [];

  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly asientos: AsientoService,
    private readonly repositorio: AnulacionRepository,
  ) {}

  alAnular(gancho: GanchoAnulacion): void {
    this.ganchos.push(gancho);
  }

  /** Lo mismo que `revertir`, dentro de la transacción de quien llama. */
  revertirEn(manager: EntityManager, id: string, body: AnularBody & { motivo: string }, idPersona: string) {
    return this.anular(manager, Number(id), body.motivo, body, false, idPersona);
  }

  async revertir(id: string, body: AnularBody = {}, solicitud?: SolicitudIdempotente) {
    const data = await this.ejecutar(id, body, false, solicitud);
    return { success: true, message: 'Asiento revertido correctamente con movimientos inversos.', data };
  }

  async anularVenta(id: string, body: AnularBody = {}, solicitud?: SolicitudIdempotente) {
    const data = await this.ejecutar(id, body, true, solicitud);
    return { success: true, message: `Venta ${id} anulada correctamente.`, data };
  }

  private ejecutar(idTexto: string, body: AnularBody, soloVenta: boolean, solicitud?: SolicitudIdempotente) {
    const id = Number(idTexto);
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new BadRequestException('El asiento indicado no es válido.');
    }
    const motivo = toOptionalString(body?.motivo);
    if (!motivo) {
      throw new ErrorNegocio(
        HttpStatus.BAD_REQUEST,
        'El motivo es obligatorio para anular un documento contabilizado.',
        {
          code: 'DATO_OBLIGATORIO',
          field: 'motivo',
        },
      );
    }
    // La misma operación por ambas rutas: repetir la clave no puede anular dos veces.
    return this.idempotencia.ejecutar('documento.anular', solicitud, { id, body }, (manager) =>
      this.anular(manager, id, motivo, body, soloVenta, solicitud?.idUsuario),
    );
  }

  private async anular(
    manager: EntityManager,
    id: number,
    motivo: string,
    body: AnularBody,
    soloVenta: boolean,
    user?: string,
  ) {
    for (const gancho of this.ganchos) await gancho.antes(manager, String(id), user);
    const original = await this.repositorio.bloquearAsiento(manager, id);
    if (!original) throw new NotFoundException('No se encontró el asiento que quieres anular.');
    if (original.id_transaccion_revertida) {
      throw new BadRequestException(
        `La transacción ${id} ya es un asiento de reversión. Registra un asiento nuevo en lugar de revertir una reversión.`,
      );
    }

    const venta = await this.repositorio.buscarVenta(manager, id);
    if (soloVenta && !venta) throw new NotFoundException(`La transacción ${id} no es una venta.`);

    const previa = await this.repositorio.buscarReversion(manager, id);
    // Antes se podía revertir el asiento de una venta sin devolver el inventario ni anular
    // la venta. Esas ventas se completan aquí usando la reversión que ya existe.
    const completarAnterior = Boolean(previa && soloVenta && venta?.estado_documento !== 'ANULADO');
    if (previa && !completarAnterior) {
      throw new ErrorNegocio(
        HttpStatus.CONFLICT,
        `La transacción ${id} ya fue revertida por el asiento ${previa.id_transaccion}.`,
        { code: 'DOCUMENTO_CONTABILIZADO' },
      );
    }

    const fecha = completarAnterior
      ? String((previa as Fila).fecha_transaccion)
      : this.resolverFecha(body.fecha_transaccion, String(original.fecha_transaccion));
    const reverso = completarAnterior
      ? { transaccion: previa as Fila, movimientos: [] as Fila[] }
      : await this.asientoInverso(manager, original, fecha, motivo, body, user);
    const idReversion = Number(reverso.transaccion.id_transaccion);

    const inventario = await this.repositorio.devolverInventario(manager, id, idReversion, fecha, user);
    const ventaAnulada = venta ? await this.repositorio.anularVenta(manager, id, idReversion, motivo, user) : null;
    const clases = venta ? await this.anularClases(manager, id, body.anular_clase, user) : [];
    const pago = await this.repositorio.anularPagoEmpleado(manager, id, user);
    const salida = { caja: body.caja, fuera_de_caja: body.fuera_de_caja, qr_a_favor: body.qr_a_favor };
    const anulado = { idReversion: String(idReversion), fecha, motivo, idPersona: user ?? '0', salida };
    for (const gancho of this.ganchos) await gancho.despues(manager, String(id), anulado);

    return {
      asiento_original: original,
      asiento_reverso: reverso.transaccion,
      movimientos_reverso: reverso.movimientos,
      totales: sumMovimientos(reverso.movimientos),
      venta: ventaAnulada,
      inventario_devuelto: inventario,
      clases_anuladas: clases,
      pago_empleado: pago ?? null,
    };
  }

  private async asientoInverso(
    manager: EntityManager,
    original: Fila,
    fecha: string,
    motivo: string,
    body: AnularBody,
    user?: string,
  ) {
    const id = Number(original.id_transaccion);
    const movimientos = await this.repositorio.movimientosDe(manager, id);
    if (movimientos.length === 0) {
      throw new BadRequestException('El asiento no tiene movimientos activos para revertir.');
    }

    const referencias = Object.fromEntries(COLUMNAS_CABECERA.map((columna) => [columna, original[columna]]));
    return this.asientos.crear(
      manager,
      {
        ...referencias,
        fecha_transaccion: fecha,
        sub_tipo_transaccion: 'REVERSO',
        glosa: String(
          toOptionalString(body.glosa) ??
            `Reversión del asiento ${await this.repositorio.numeroDe(manager, id)} - ${motivo}`,
        ).slice(0, 300),
        id_transaccion_revertida: id,
        motivo_reversion: motivo,
        fecha_reversion: new Date(),
        id_usuario_reversion: user ?? null,
      },
      movimientos.map((movimiento) => ({
        id_cuenta: Number(movimiento.id_cuenta),
        debe: toMoneyNumber(movimiento.haber),
        haber: toMoneyNumber(movimiento.debe),
      })),
      user,
    );
  }

  /** El inverso nunca es anterior al original: dejaría un mes con la corrección y no el error. */
  private resolverFecha(solicitada: unknown, fechaOriginal: string): string {
    if (!toOptionalString(solicitada)) {
      const hoy = hoyLaPaz();
      return hoy < fechaOriginal ? fechaOriginal : hoy;
    }
    const fecha = exigirFechaContable(solicitada, 'fecha_transaccion');
    if (fecha < fechaOriginal) {
      throw new ErrorNegocio(
        HttpStatus.UNPROCESSABLE_ENTITY,
        `La anulación no puede tener fecha anterior al documento original (${fechaOriginal}).`,
        { code: 'REGLA_NO_CUMPLIDA', field: 'fecha_transaccion' },
      );
    }
    return fecha;
  }

  private async anularClases(manager: EntityManager, id: number, opcion: unknown, user?: string): Promise<number[]> {
    if (opcion === false) return [];
    const clases = await this.repositorio.clasesPorAnular(manager, id, opcion === true);
    for (const idClase of clases) {
      const planilla = await this.repositorio.claseEnPlanilla(manager, idClase);
      if (planilla) {
        throw new ErrorNegocio(
          HttpStatus.CONFLICT,
          `La clase ${idClase} está en el pago al tutor ${planilla.id_pago_tutor} (${planilla.estado_pago}). ` +
            'Anula primero ese pago, o anula solo la venta dejando la clase como dictada.',
          { code: 'CLASE_EN_PLANILLA', field: 'anular_clase' },
        );
      }
      await this.repositorio.anularClase(manager, idClase, user);
    }
    return clases;
  }
}
