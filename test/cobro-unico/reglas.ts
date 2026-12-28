import { YA_NO_PUEDE } from '../../src/common/permisos/permisos-efectivos';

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
  // Sin tienda solo cobra quien no cierra caja, y lo que nació de un QR no lleva efectivo.
  'todo efectivo está en una caja o se sabe quién lo tiene': `
    SELECT c.numero, c.efectivo FROM contabilidad.cobro_caja c
     WHERE c.estado <> 'ANULADO' AND c.efectivo > 0 AND c.id_tienda IS NULL
       AND (c.viene_de IS NOT NULL OR NOT ${YA_NO_PUEDE('c.id_usuario_creador', 'CAJA.MI_CIERRE.CERRAR')})`,
  'nadie da el check a un pago que registró, ni con otro documento de por medio': `
    WITH RECURSIVE antes AS (
      SELECT c.numero, c.revisado_por, c.viene_de FROM contabilidad.cobro_caja c WHERE c.revisado_por IS NOT NULL AND c.viene_de IS NOT NULL
      UNION SELECT a.numero, a.revisado_por, c.viene_de FROM antes a JOIN contabilidad.cobro_caja c ON c.numero = a.viene_de)
    SELECT a.numero, a.viene_de FROM antes a WHERE a.revisado_por IN (
      SELECT e.id_usuario FROM contabilidad.cobro_caja_evento e JOIN contabilidad.cobro_caja c USING (id_cobro)
       WHERE c.numero = a.viene_de AND e.tipo IN ('REGISTRADO', 'CORREGIDO', 'ANULADO')
      UNION SELECT id_usuario_creador FROM contabilidad.paquete_alumno WHERE numero = a.viene_de
      UNION SELECT id_usuario_creador FROM contabilidad.recibo_cobro WHERE numero = a.viene_de)`,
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
  'el saldo que usan las clases declaradas y los cobros existe o está por entrar': `
    SELECT * FROM (SELECT e.id_persona,
        (SELECT COALESCE(SUM(disponible), 0) FROM contabilidad.fn_partidas_a_favor(e.id_persona)) AS hay,
        (SELECT COALESCE(SUM(v.importe), 0) FROM contabilidad.v_anticipo_de_clase v WHERE v.id_estudiante = e.id_persona AND NOT v.revisado) AS entra,
        (SELECT COALESCE(SUM(a.saldo_a_favor + contabilidad.fn_pagado_en_caja(d.id_declaracion, a.id_estudiante)), 0) FROM contabilidad.declaracion_alumno a JOIN contabilidad.declaracion_cobro d USING (id_declaracion, version)
          WHERE a.id_estudiante = e.id_persona AND d.estado IN ('POR_CONFIRMAR', 'OBSERVADA')) AS declarado,
        (SELECT COALESCE(SUM(c.saldo_a_favor), 0) FROM contabilidad.cobro_caja c WHERE c.id_estudiante = e.id_persona AND c.${ABIERTO}) AS cobrado
      FROM persona.persona_estudiante e) x WHERE declarado + cobrado > hay + entra`,
  // La agenda no calcula el saldo de quien cumple esto: si diera otra cosa, lo mostraría en cero.
  'sin partida a favor ni anticipo, el saldo es cero en cualquier clase': `
    SELECT e.id_persona, c.id_cita FROM persona.persona_estudiante e CROSS JOIN servicios_educativos.cita c
     WHERE NOT EXISTS (SELECT FROM contabilidad.fn_partidas_a_favor(e.id_persona))
       AND NOT EXISTS (SELECT FROM contabilidad.v_anticipo_de_clase v WHERE v.id_estudiante = e.id_persona)
       AND contabilidad.fn_saldo_a_favor(e.id_persona, c.inicio::date, c.id_cita) <> 0`,
  'lo pagado por adelantado para una clase sigue estando': `
    SELECT * FROM (SELECT v.id_estudiante, SUM(v.importe) AS clases,
        (SELECT COALESCE(SUM(disponible), 0) FROM contabilidad.fn_partidas_a_favor(v.id_estudiante)) AS hay
      FROM contabilidad.v_anticipo_de_clase v WHERE v.revisado GROUP BY 1) x WHERE clases > hay`,
  'de un paquete no se toman más horas de las que trae': `
    SELECT numero FROM contabilidad.paquete_alumno WHERE reservados + usados + vencidos > minutos`,
  'de unas horas solo queda a favor lo que entró con check': `
    SELECT * FROM contabilidad.v_horas_a_favor_sin_respaldo`,
  // Contado de otra manera que en la vista: todo el dinero del paquete, menos lo que valió lo usado y lo vencido.
  'lo que queda a favor de un paquete no pasa de lo pagado menos lo gastado': `
    SELECT q.numero FROM contabilidad.paquete_alumno q
      JOIN (SELECT id_paquete_alumno, SUM(valor - a_deuda - perdonado) AS a_favor, SUM(valor) AS valor FROM contabilidad.horas_a_favor
             WHERE estado = 'APROBADO' GROUP BY 1) h USING (id_paquete_alumno)
      LEFT JOIN contabilidad.v_deuda_de_cobro v ON v.id_transaccion = q.id_transaccion
            AND v.id_renglon IN (SELECT id_renglon FROM contabilidad.cobro_caja_renglon WHERE id_paquete_alumno = q.id_paquete_alumno)
      LEFT JOIN contabilidad.partida_abierta b ON b.id_transaccion = q.id_transaccion AND b.entidad_tipo = 'ESTUDIANTE_CXC' AND b.importe > 0
            AND (q.id_cobro IS NULL OR b.id_partida = v.id_partida)
     WHERE h.a_favor > 0 AND h.a_favor > q.precio - q.debe - (q.precio - h.valor)
       + COALESCE((SELECT SUM(r.importe) FROM contabilidad.cobro_caja_renglon r JOIN contabilidad.cobro_caja c USING (id_cobro, version)
                    WHERE r.id_partida = b.id_partida AND c.estado = 'REVISADO'), 0)
       + COALESCE((SELECT SUM(r.importe) FROM contabilidad.cobro_caja_renglon r JOIN contabilidad.cobro_caja c USING (id_cobro, version)
                    JOIN contabilidad.castigo_deuda_detalle d USING (id_castigo) WHERE d.id_partida = b.id_partida AND c.estado = 'REVISADO'), 0)
       + COALESCE((SELECT SUM(a.importe) FROM contabilidad.partida_aplicacion a JOIN contabilidad.recibo_cobro r USING (id_transaccion)
                    WHERE a.id_partida = b.id_partida
                      AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion t WHERE t.id_transaccion_revertida = r.id_transaccion)), 0)`,
  'un QR no se reparte por más de lo que fue': `
    SELECT q.referencia, q.monto, SUM(p.importe) FROM contabilidad.pago_qr q JOIN contabilidad.pago_qr_parte p USING (referencia)
     GROUP BY 1, 2 HAVING SUM(p.importe) > q.monto`,
  'ninguna rebaja sobre el límite baja una deuda sin quien la autorice': `
    SELECT numero FROM contabilidad.rebaja_deuda WHERE sobre_el_limite AND estado IN ('POR_REVISAR', 'REVISADA') AND autorizada_por IS NULL`,
};
