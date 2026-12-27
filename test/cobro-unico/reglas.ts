const ABIERTO = `estado IN ('POR_REVISAR', 'OBSERVADO')`;

/** Lo que nunca puede pasar con los cobros de ventanilla, además de lo que ya mira `descuadres`. */
export const REGLAS: Record<string, string> = {
  'lo cobrado por revisar no pasa de lo que falta': `
    SELECT id_partida, saldo, contabilidad.fn_apartado_partida(id_partida) AS apartado FROM contabilidad.partida_abierta
     WHERE entidad_tipo = 'ESTUDIANTE_CXC' AND contabilidad.fn_apartado_partida(id_partida) > GREATEST(saldo, 0)`,
  'ninguna deuda ni saldo a favor cambia de signo': `
    SELECT id_partida, importe, saldo FROM contabilidad.partida_abierta WHERE saldo * importe < 0 OR abs(saldo) > abs(importe)`,
  'el saldo a favor alcanza para los cobros que lo usan': `
    SELECT c.id_estudiante, SUM(c.saldo_a_favor) FROM contabilidad.cobro_caja c WHERE c.${ABIERTO} AND c.saldo_a_favor > 0 GROUP BY 1
    HAVING SUM(c.saldo_a_favor) > (SELECT COALESCE(SUM(disponible), 0) FROM contabilidad.fn_partidas_a_favor(c.id_estudiante))`,
  'las existencias alcanzan para lo vendido sin entregar': `
    SELECT id_bien, cantidad_disponible FROM inventario.v_stock_bien WHERE inventario.fn_apartado(id_bien) > cantidad_disponible`,
  'solo lo que tuvo el check está en los libros': `
    SELECT numero, estado FROM contabilidad.cobro_caja WHERE estado <> 'ANULADO' AND (estado = 'REVISADO') <> (id_transaccion IS NOT NULL)`,
  // Quien no cierra una caja no tiene tienda: lo entrega a contabilidad.
  'la caja tiene lo de cada cobro vigente': `
    SELECT c.numero, c.estado FROM contabilidad.cobro_caja c LEFT JOIN contabilidad.caja_paquete k USING (id_cobro)
     WHERE c.id_tienda IS NOT NULL GROUP BY c.id_cobro
    HAVING (COALESCE(SUM(k.efectivo), 0), COALESCE(SUM(k.qr), 0))
        <> (CASE WHEN c.estado = 'ANULADO' THEN 0 ELSE c.efectivo END, CASE WHEN c.estado = 'ANULADO' THEN 0 ELSE c.qr END)`,
  'cada cobro usa de su QR lo que dice': `
    SELECT c.numero, c.qr FROM contabilidad.cobro_caja c
      LEFT JOIN (SELECT documento, SUM(importe) AS importe FROM contabilidad.pago_qr_parte GROUP BY 1) p ON p.documento = c.numero
     WHERE COALESCE(p.importe, 0) <> CASE WHEN c.estado = 'ANULADO' THEN 0 ELSE c.qr END`,
  'una deuda anterior al sistema no llega a ingresos': `
    SELECT c.numero FROM contabilidad.cobro_caja c JOIN contabilidad.cobro_caja_renglon r USING (id_cobro, version)
     WHERE c.id_transaccion IS NOT NULL AND r.clase_cargo = 'ANTERIOR' GROUP BY c.id_cobro
    HAVING SUM(r.importe) <> (SELECT COALESCE(SUM(m.haber), 0) FROM contabilidad.transaccion_movimiento_cuenta m
       WHERE m.id_transaccion = c.id_transaccion AND m.id_cuenta = (SELECT id_cuenta FROM contabilidad.configuracion_cuenta_operativa WHERE codigo = 'SALDO_ANTERIOR_CXC'))`,
  'de una deuda castigada no se cobra más de lo castigado': `
    SELECT g.numero FROM contabilidad.castigo_deuda g JOIN contabilidad.cobro_caja_renglon r USING (id_castigo)
      JOIN contabilidad.cobro_caja c ON c.id_cobro = r.id_cobro AND c.version = r.version
     WHERE c.estado <> 'ANULADO' GROUP BY g.id_castigo HAVING SUM(r.importe) > g.importe`,
};
