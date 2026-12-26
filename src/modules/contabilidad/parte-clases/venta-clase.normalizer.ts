import { BadRequestException, HttpStatus, Injectable } from '@nestjs/common';
import { conIndice, ErrorNegocio } from '../../../common/errors/error-negocio';
import { toMoneyNumber, toOptionalPositiveInt, toOptionalString } from '../../../common/utils/accounting.util';
import { etiquetaCampo } from '../../../common/utils/database-error-mensajes';
import { exigirFechaContable, hoyLaPaz } from '../../../common/utils/fecha-negocio.util';
import { normalizarMotivoClase } from '../../../common/utils/motivo-clase.util';
import { VentaClaseBody, VentaClaseItem } from './venta-clase.types';

const datoInvalido = (mensaje: string, field: string) =>
  new ErrorNegocio(HttpStatus.BAD_REQUEST, mensaje, { code: 'DATO_INVALIDO', field });

/** Glosa del asiento de una fila. */
export function glosaDe(item: VentaClaseItem): string {
  const estudiante =
    item.estudianteTexto || (item.idEstudiante ? `estudiante ${item.idEstudiante}` : 'estudiante no identificado');
  return `Venta clase pasada - ${estudiante} - ${item.materiaTexto || item.motivoClase || 'Clase pasada'}`.slice(
    0,
    300,
  );
}

/** Traduce las filas del parte de clases al modelo interno. No toca la base de datos. */
@Injectable()
export class VentaClaseNormalizer {
  normalize(payload: VentaClaseBody, batch: boolean): VentaClaseItem[] {
    const inheritedFecha = payload?.fecha ?? payload?.fecha_transaccion;
    const candidate = batch ? payload?.items : (payload?.items ?? [payload]);

    if (!Array.isArray(candidate) || candidate.length === 0) {
      throw new BadRequestException(
        batch ? 'El parte debe tener al menos una fila.' : 'Falta la fila de la clase que quieres registrar.',
      );
    }

    if (!batch && candidate.length !== 1) {
      throw new BadRequestException('Aquí se registra una sola clase. Para varias, usa el parte de clases.');
    }

    if (candidate.length > 500) {
      throw new BadRequestException('No se pueden registrar más de 500 filas a la vez.');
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
      throw new BadRequestException(`La fila ${index + 1} no tiene un formato válido.`);
    }

    const item = raw as Record<string, unknown>;
    const fecha = exigirFechaContable(item.fecha ?? item.fecha_transaccion ?? inheritedFecha ?? hoyLaPaz(), 'fecha');
    this.assertNoFiscalAmount(item.porcentaje_impuesto);
    this.assertNoFiscalAmount(item.monto_impuesto ?? item.iva ?? item.impuesto);
    const montoEfectivo = toMoneyNumber(item.monto_efectivo ?? item.efectivo ?? 0);
    const montoQr = toMoneyNumber(item.monto_qr ?? item.qr ?? 0);
    const montoCxc = toMoneyNumber(item.monto_cxc ?? item.cxc ?? item.cuenta_por_cobrar ?? 0);
    const montoPaquete = toMoneyNumber(item.monto_paquete ?? item.paquete ?? item.paq ?? 0);
    const montoPagoDeclarado = toMoneyNumber(montoEfectivo + montoQr + montoCxc + montoPaquete);
    const cantidad = this.toPositiveNumber(item.cantidad ?? 1, 'La cantidad de horas');
    const precioUnitarioRaw = item.precio_unitario ?? item.precio ?? item.monto_unitario;
    const sinPrecio = precioUnitarioRaw === undefined || precioUnitarioRaw === null || precioUnitarioRaw === '';
    const precioUnitario = toMoneyNumber(sinPrecio ? montoPagoDeclarado / cantidad : precioUnitarioRaw);

    // El descuento y el recargo se declaran; nunca se deducen de lo que se pagó. Si falta
    // dinero, la fila no cuadra y quien registra decide si es deuda o descuento.
    const porcentajeDescuento = toMoneyNumber(item.porcentaje_descuento ?? 0);
    const bruto = toMoneyNumber(cantidad * precioUnitario);
    let montoDescuento = Math.max(
      toMoneyNumber(item.monto_descuento ?? 0),
      toMoneyNumber((bruto * porcentajeDescuento) / 100),
    );
    let montoRecargo = toMoneyNumber(item.monto_recargo ?? item.recargo ?? 0);
    // Sin precio, este sale de dividir lo pagado: 100 entre 3 horas deja un centavo suelto
    // que se ajusta para que el total sea exactamente lo cobrado.
    if (sinPrecio && montoDescuento === 0 && montoRecargo === 0) {
      montoRecargo = Math.max(toMoneyNumber(montoPagoDeclarado - bruto), 0);
      montoDescuento = Math.max(toMoneyNumber(bruto - montoPagoDeclarado), 0);
    }

    for (const [label, value] of [
      ['monto_efectivo', montoEfectivo],
      ['monto_qr', montoQr],
      ['monto_cxc', montoCxc],
      ['monto_paquete', montoPaquete],
      ['precio_unitario', precioUnitario],
      ['porcentaje_descuento', porcentajeDescuento],
      ['monto_descuento', montoDescuento],
      ['monto_recargo', montoRecargo],
    ] as const) {
      if (value < 0) throw datoInvalido(`Fila ${index + 1}: ${etiquetaCampo(label)} no puede ser negativo.`, label);
    }

    if (precioUnitario <= 0 && montoPagoDeclarado <= 0) {
      throw new BadRequestException(
        `La fila ${index + 1} debe tener importe positivo en efectivo, QR, cuenta por cobrar, paquete o precio.`,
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
      porcentajeDescuento,
      montoDescuento,
      montoRecargo,
      montoEfectivo,
      montoQr,
      montoCxc,
      montoPaquete,
      montoPagoDeclarado,
      moneda: toOptionalString(item.moneda)?.slice(0, 3).toUpperCase() || 'BOB',
    };
  }

  private assertNoFiscalAmount(value: unknown): void {
    const parsed = toMoneyNumber(value ?? 0);
    if (parsed !== 0) {
      throw new BadRequestException(
        'El parte de clases no registra impuestos: quita el importe o el porcentaje de impuesto.',
      );
    }
  }

  private toPositiveNumber(value: unknown, label: string): number {
    const parsed = ['number', 'string'].includes(typeof value) ? Number(value) : NaN;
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
