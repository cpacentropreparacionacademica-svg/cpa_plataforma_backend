/** Los documentos de compras y deudas, y dónde se guarda cada uno. */
export const DOCUMENTOS = {
  COMPRA: { tabla: 'contabilidad.compra', llave: 'id_compra', fecha: 'fecha', nombre: 'La compra' },
  PAGO_PROVEEDOR: {
    tabla: 'contabilidad.pago_proveedor',
    llave: 'id_pago_proveedor',
    fecha: 'fecha',
    nombre: 'El pago al proveedor',
  },
  AJUSTE: {
    tabla: 'contabilidad.ajuste_existencias',
    llave: 'id_ajuste',
    fecha: 'fecha',
    nombre: 'La corrección de existencias',
  },
  DEUDA: { tabla: 'deuda.deuda', llave: 'id_deuda', fecha: 'fecha_inicio', nombre: 'La deuda' },
  CUOTA: { tabla: 'deuda.pago', llave: 'id_pago', fecha: 'fecha_pago', nombre: 'La cuota' },
  REVISION: { tabla: 'contabilidad.regularizacion', llave: 'id_regularizacion', fecha: 'fecha', nombre: 'La decisión' },
} as const;

export type TipoDocumento = keyof typeof DOCUMENTOS;
export const TIPOS_DOCUMENTO = Object.keys(DOCUMENTOS) as TipoDocumento[];

/** Una fila por documento, con las mismas columnas para todos. */
export const DOCUMENTOS_SQL = `
  SELECT 'COMPRA' AS tipo, c.id_compra AS id, c.numero, c.fecha, c.detalle::text AS detalle, p.nombre_proveedor AS titular,
         c.total AS importe, s.saldo AS por_pagar, c.id_transaccion, c.estado, c.motivo_anulacion, c.id_transaccion_anulacion,
         c.id_usuario_creador, c.fecha_registro
    FROM contabilidad.compra c JOIN contabilidad.v_compra_saldo s USING (id_compra)
    LEFT JOIN persona.proveedor p ON p.id_proveedor = c.id_proveedor
  UNION ALL
  SELECT 'PAGO_PROVEEDOR', g.id_pago_proveedor, g.numero, g.fecha, g.detalle, p.nombre_proveedor,
         g.importe, 0, g.id_transaccion, g.estado, g.motivo_anulacion, g.id_transaccion_anulacion, g.id_usuario_creador, g.fecha_registro
    FROM contabilidad.pago_proveedor g JOIN persona.proveedor p USING (id_proveedor)
  UNION ALL
  SELECT 'AJUSTE', a.id_ajuste, a.numero, a.fecha,
         format('%s: de %s a %s. %s', b.nombre, trim_scale(a.antes), trim_scale(a.contadas), a.motivo), NULL,
         a.importe, 0, a.id_transaccion, a.estado, a.motivo_anulacion, a.id_transaccion_anulacion, a.id_usuario_creador, a.fecha_registro
    FROM contabilidad.ajuste_existencias a JOIN inventario.bien b USING (id_bien)
  UNION ALL
  SELECT 'DEUDA', d.id_deuda, d.numero, d.fecha_inicio, d.observaciones, p.nombre_proveedor,
         d.monto_inicial, s.saldo, d.id_transaccion, d.estado, d.motivo_anulacion, d.id_transaccion_anulacion, t.id_usuario_creador, t.fecha_registro
    FROM deuda.deuda d JOIN deuda.v_deuda_saldo s USING (id_deuda) JOIN persona.proveedor p ON p.id_proveedor = d.id_proveedor
    LEFT JOIN contabilidad.transaccion t ON t.id_transaccion = d.id_transaccion
   WHERE d.motivo IS NOT NULL AND d.numero IS NOT NULL
  UNION ALL
  SELECT 'CUOTA', g.id_pago, g.numero, g.fecha_pago, g.observaciones, p.nombre_proveedor,
         g.capital_amortizado + g.interes_pagado + g.seguro_desgravamen_pagado + g.otros_recargos_pagados, 0, g.id_transaccion,
         g.estado, g.motivo_anulacion, g.id_transaccion_anulacion, t.id_usuario_creador, t.fecha_registro
    FROM deuda.pago g JOIN deuda.deuda d USING (id_deuda) JOIN persona.proveedor p USING (id_proveedor)
    JOIN contabilidad.transaccion t ON t.id_transaccion = g.id_transaccion
  UNION ALL
  SELECT 'REVISION', r.id_regularizacion, r.numero, r.fecha, r.nota, NULL, r.importe, 0, r.id_transaccion, r.estado,
         r.motivo_anulacion, r.id_transaccion_anulacion, r.id_usuario_creador, r.fecha_registro
    FROM contabilidad.regularizacion r`;
