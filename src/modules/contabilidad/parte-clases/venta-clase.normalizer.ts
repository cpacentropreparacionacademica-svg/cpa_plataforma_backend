import { BadRequestException, HttpStatus, Injectable } from '@nestjs/common';
import { conIndice, ErrorNegocio } from '../../../common/errors/error-negocio';
import { toMoneyNumber, toOptionalPositiveInt, toOptionalString } from '../../../common/utils/accounting.util';
import { exigirFecha, hoyLaPaz } from '../../../common/utils/fecha-negocio.util';
import { normalizarMotivoClase } from '../../../common/utils/motivo-clase.util';
import { VentaClaseBody, VentaClaseItem } from './venta-clase.types';

const datoInvalido = (mensaje: string, field: string) =>
  new ErrorNegocio(HttpStatus.BAD_REQUEST, mensaje, { code: 'DATO_INVALIDO', field });

/** Traduce las filas del parte de clases al modelo interno. No toca la base de datos. */
@Injectable()
export class VentaClaseNormalizer {
  normalize(payload: VentaClaseBody, batch: boolean): VentaClaseItem[] {
    const inheritedFecha = payload?.fecha ?? payload?.fecha_transaccion;
    const candidate = batch ? payload?.items : (payload?.items ?? [payload]);

    if (!Array.isArray(candidate) || candidate.length === 0) {
      throw new BadRequestException(
        batch
          ? 'items debe contener al menos una fila del parte de clases pasadas.'
          : 'Debe enviar una fila o { items: [fila] } para registrar la venta de clase.',
      );
    }

    if (!batch && candidate.length !== 1) {
      throw new BadRequestException('Para registrar varias filas usa /api/contabilidad/venta-clase/registrar-batch.');
    }

    if (candidate.length > 500) {
      throw new BadRequestException('No se pueden registrar más de 500 filas por batch.');
    }

    return candidate.map((raw, index) => {
      try {
        return this.normalizarFila(raw, index, inheritedFecha);
      } catch (error) {
        throw conIndice(error, index);
      }
    });
  }

  private normalizarFila(raw: unknown, index: number, inheritedFecha: unknown): VentaClaseItem {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new BadRequestException(`La fila ${index + 1} debe ser un objeto JSON.`);
    }

    const item = raw as Record<string, unknown>;
    const fecha = exigirFecha(item.fecha ?? item.fecha_transaccion ?? inheritedFecha ?? hoyLaPaz(), 'fecha');
    this.assertNoFiscalAmount(item.porcentaje_impuesto, `items[${index}].porcentaje_impuesto`);
    this.assertNoFiscalAmount(item.monto_impuesto ?? item.iva ?? item.impuesto, `items[${index}].monto_impuesto`);
    const montoEfectivo = toMoneyNumber(item.monto_efectivo ?? item.efectivo ?? 0);
    const montoQr = toMoneyNumber(item.monto_qr ?? item.qr ?? 0);
    const montoCxc = toMoneyNumber(item.monto_cxc ?? item.cxc ?? item.cuenta_por_cobrar ?? 0);
    const montoPaquete = toMoneyNumber(item.monto_paquete ?? item.paquete ?? item.paq ?? 0);
    const montoPagoDeclarado = toMoneyNumber(montoEfectivo + montoQr + montoCxc + montoPaquete);
    const cantidad = this.toPositiveNumber(item.cantidad ?? 1, `items[${index}].cantidad`);
    const precioUnitarioRaw = item.precio_unitario ?? item.precio ?? item.monto_unitario;
    const precioUnitario =
      precioUnitarioRaw === undefined || precioUnitarioRaw === null || precioUnitarioRaw === ''
        ? toMoneyNumber(montoPagoDeclarado / cantidad)
        : toMoneyNumber(precioUnitarioRaw);

    for (const [label, value] of [
      ['monto_efectivo', montoEfectivo],
      ['monto_qr', montoQr],
      ['monto_cxc', montoCxc],
      ['monto_paquete', montoPaquete],
      ['precio_unitario', precioUnitario],
    ] as const) {
      if (value < 0) throw datoInvalido(`items[${index}].${label} no puede ser negativo.`, label);
    }

    if (precioUnitario <= 0 && montoPagoDeclarado <= 0) {
      throw new BadRequestException(
        `La fila ${index + 1} debe tener importe positivo en efectivo, QR, CxC, paquete o precio_unitario.`,
      );
    }

    return {
      source: item,
      fecha,
      horaIngreso: this.toOptionalTimeString(item.hora_ingreso ?? item.hora_llegada, 'hora_ingreso'),
      horaSalida: this.toOptionalTimeString(item.hora_salida, 'hora_salida'),
      idEstudiante: toOptionalPositiveInt(item.id_estudiante ?? item.id_cliente),
      estudianteTexto: toOptionalString(
        item.estudiante_texto ?? item.nombre_estudiante ?? item.nombre_completo_estudiante,
      ),
      idTutor: toOptionalPositiveInt(item.id_tutor),
      tutorTexto: toOptionalString(item.tutor_texto ?? item.nombre_tutor),
      idAula: toOptionalPositiveInt(item.id_aula ?? item.id_espacio),
      idMateriaTree: toOptionalPositiveInt(item.id_materia_tree ?? item.id_tree),
      idProductoEducativo: toOptionalPositiveInt(item.id_producto_educativo),
      idProductoTienda: toOptionalPositiveInt(item.id_producto_tienda ?? item.id_bien),
      idCursoVersion: toOptionalPositiveInt(item.id_curso_version),
      idSucursal: toOptionalPositiveInt(item.id_sucursal),
      idTienda: toOptionalPositiveInt(item.id_tienda),
      idClasePorHora: toOptionalPositiveInt(item.id_clase_por_hora ?? item.id_clase),
      motivoClase: normalizarMotivoClase(item.motivo_clase ?? item.motivo, 'motivo_clase'),
      materiaTexto: toOptionalString(item.materia_texto ?? item.materia ?? item.producto ?? item.materia_producto),
      tema: toOptionalString(item.tema),
      subtema: toOptionalString(item.subtema),
      situacionBase: toOptionalString(item.situacion_base ?? item.sit_base) ?? 'CLASE_PASADA',
      observaciones: toOptionalString(item.observaciones),
      cantidad,
      precioUnitario,
      porcentajeDescuento: toMoneyNumber(item.porcentaje_descuento ?? 0),
      montoDescuento: this.inferMontoDescuento(cantidad, precioUnitario, montoPagoDeclarado, item),
      montoRecargo: this.inferMontoRecargo(cantidad, precioUnitario, montoPagoDeclarado, item),
      montoEfectivo,
      montoQr,
      montoCxc,
      montoPaquete,
      montoPagoDeclarado,
      moneda: toOptionalString(item.moneda)?.slice(0, 3).toUpperCase() || 'BOB',
    };
  }

  private inferMontoDescuento(
    cantidad: number,
    precioUnitario: number,
    montoPagoDeclarado: number,
    item: Record<string, unknown>,
  ): number {
    const explicit = toMoneyNumber(item.monto_descuento ?? 0);
    const porcentaje = toMoneyNumber(item.porcentaje_descuento ?? 0);
    const bruto = toMoneyNumber(cantidad * precioUnitario);
    const porcentajeMonto = toMoneyNumber((bruto * porcentaje) / 100);
    const baseDiscount = Math.max(explicit, porcentajeMonto);
    const explicitRecargo = toMoneyNumber(item.monto_recargo ?? item.recargo ?? 0);

    if (montoPagoDeclarado > 0 && baseDiscount === 0 && explicitRecargo === 0 && montoPagoDeclarado < bruto) {
      return toMoneyNumber(bruto - montoPagoDeclarado);
    }

    return toMoneyNumber(baseDiscount);
  }

  private inferMontoRecargo(
    cantidad: number,
    precioUnitario: number,
    montoPagoDeclarado: number,
    item: Record<string, unknown>,
  ): number {
    const explicit = toMoneyNumber(item.monto_recargo ?? item.recargo ?? 0);
    const explicitDiscount = toMoneyNumber(item.monto_descuento ?? 0);
    const porcentaje = toMoneyNumber(item.porcentaje_descuento ?? 0);
    const bruto = toMoneyNumber(cantidad * precioUnitario);

    if (
      montoPagoDeclarado > 0 &&
      explicit === 0 &&
      explicitDiscount === 0 &&
      porcentaje === 0 &&
      montoPagoDeclarado > bruto
    ) {
      return toMoneyNumber(montoPagoDeclarado - bruto);
    }

    return explicit;
  }

  private assertNoFiscalAmount(value: unknown, label: string): void {
    const parsed = toMoneyNumber(value ?? 0);
    if (parsed !== 0) {
      throw new BadRequestException(
        `${label} ya no se acepta en parte de clases pasadas. El registro automático de venta no usa IVA, crédito fiscal ni cuentas fiscales.`,
      );
    }
  }

  private toPositiveNumber(value: unknown, label: string): number {
    const parsed = Number(value ?? 0);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new BadRequestException(`${label} debe ser un número positivo.`);
    }
    return Math.round(parsed * 1000000) / 1000000;
  }

  private toOptionalTimeString(value: unknown, campo: string): string | undefined {
    const text = toOptionalString(value);
    if (!text) return undefined;
    const normalized = text.length === 5 ? `${text}:00` : text;
    if (!/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(normalized)) {
      throw datoInvalido(`La hora '${text}' debe tener formato HH:mm o HH:mm:ss.`, campo);
    }
    return normalized;
  }
}
