import { HttpStatus } from '@nestjs/common';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { etiquetaCampo } from '../../common/utils/database-error-mensajes';
import { ResourceConfig } from '../resource-registry';

const REVERTIR =
  'Un asiento contabilizado no se edita ni se elimina. Reviértelo con la opción «Anular» y registra uno nuevo.';
const ANULAR_VENTA =
  'Una venta contabilizada no se edita ni se elimina. Anúlala con la opción «Anular» y registra una nueva.';

/** Tablas que solo escribe un proceso contable, y qué hacer en lugar de editarlas. */
const DOCUMENTOS: Record<string, string> = {
  'contabilidad.transaccion': REVERTIR,
  'contabilidad.transaccion_movimiento_cuenta': REVERTIR,
  'contabilidad.transaccion_venta': ANULAR_VENTA,
  'contabilidad.transaccion_detalle_venta': ANULAR_VENTA,
  'contabilidad.venta_clase_registro': ANULAR_VENTA,
};

const DE_DOCUMENTO = [
  'numero',
  'id_transaccion',
  'estado',
  'id_transaccion_anulacion',
  'motivo_anulacion',
  'anulado_en',
  'anulado_por',
];

/** Campos que solo fija el proceso que genera el documento. */
const CAMPOS_DEL_SISTEMA: Record<string, string[]> = {
  'inventario.movimiento_detalle': ['id_transaccion', 'id_movimiento_origen', 'costo_total', 'id_ajuste'],
  'inventario.bien_lote': ['costo_compra_total'],
  'deuda.deuda': [...DE_DOCUMENTO, 'motivo', 'id_cuenta_pasivo', 'id_cuenta_amortizacion'],
  'deuda.pago': [...DE_DOCUMENTO, 'medio'],
  'administracion.empleado_registro_pago': ['id_transaccion', 'estado_pago'],
  // Una ficha no cambia de dueño: con ella cambiarían de manos el acceso y los pagos.
  'administracion.empleado': ['id_persona'],
  'persona.persona_padre': ['id_persona'],
  'persona.persona_tutor': ['id_persona'],
  'seguridad.rol': ['clase'],
};

/**
 * Lo contabilizado se corrige con un documento inverso. Los triggers de las migraciones
 * 014, 037, 039 y 041 lo garantizan en la base; aquí se responde antes y se dice cómo
 * hacerlo bien.
 */
export function assertDocumentoEditable(resource: ResourceConfig): void {
  const mensaje = DOCUMENTOS[`${resource.schema}.${resource.tableName}`];
  if (!mensaje) return;
  throw new ErrorNegocio(HttpStatus.CONFLICT, mensaje, { code: 'DOCUMENTO_CONTABILIZADO' });
}

/**
 * Al crear, enviar un campo del sistema es un error. Al editar, el formulario suele
 * devolver el registro completo tal como lo leyó: esos campos se descartan, igual que los
 * de auditoría.
 */
export function assertSinCamposDelSistema(
  resource: ResourceConfig,
  payload: Record<string, unknown>,
  modo: 'crear' | 'actualizar',
): void {
  const tabla = `${resource.schema}.${resource.tableName}`;
  if (tabla === 'inventario.movimiento_detalle' && String(payload?.tipo_movimiento ?? '').toUpperCase() === 'VENTA') {
    throw new ErrorNegocio(
      HttpStatus.UNPROCESSABLE_ENTITY,
      'Las ventas se registran desde Caja. Aquí usa ENTRADA, SALIDA, TRASPASO o AJUSTE.',
      { code: 'OPCION_NO_VALIDA', field: 'tipo_movimiento' },
    );
  }
  for (const campo of CAMPOS_DEL_SISTEMA[tabla] ?? []) {
    const valor = payload?.[campo];
    if (modo === 'actualizar' || valor === undefined || valor === null || valor === '') {
      if (payload && campo in payload) delete payload[campo];
      continue;
    }
    throw new ErrorNegocio(
      HttpStatus.UNPROCESSABLE_ENTITY,
      `El sistema asigna ${etiquetaCampo(campo)}: no se escribe a mano.`,
      {
        code: 'REGLA_NO_CUMPLIDA',
        field: campo,
      },
    );
  }
}
