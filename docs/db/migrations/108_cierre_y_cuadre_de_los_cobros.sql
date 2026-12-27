-- 108_cierre_y_cuadre_de_los_cobros.sql
-- Propósito:
--   Los cobros de ventanilla, las rebajas y los castigos (106) entran en los controles que ya existían:
--   el cierre de mes, los documentos que se contradicen y el aviso de en qué se usó un saldo. Y cuánto
--   se puede rebajar de una deuda sin permiso.
--
-- Reglas:
--   * Un mes no se cierra con cobros observados; con cobros o rebajas por revisar, solo dejando un motivo.
--   * El límite de rebaja es sobre el importe original del documento y suma las rebajas anteriores, también
--     las que se acordaron antes de cobrarlo.
--   * `v_cuadre_auxiliares` no cambia: suma desde los asientos y las partidas, donde ya están estos documentos.
--
-- Datos: no cambia nada. Idempotente.

CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_declaraciones_resueltas()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_observadas integer;
  v_pendientes integer;
BEGIN
  SELECT COUNT(*) FILTER (WHERE estado = 'OBSERVADA'), COUNT(*) FILTER (WHERE estado = 'POR_CONFIRMAR')
    INTO v_observadas, v_pendientes
    FROM contabilidad.declaracion_cobro WHERE fecha BETWEEN NEW.fecha_inicio AND NEW.fecha_fin;
  v_observadas := v_observadas + (SELECT COUNT(*) FROM contabilidad.v_clase_sin_declarar
    WHERE fecha BETWEEN NEW.fecha_inicio AND NEW.fecha_fin);
  v_pendientes := v_pendientes + (SELECT COUNT(*) FROM contabilidad.paquete_alumno
    WHERE estado IN ('POR_CONFIRMAR', 'OBSERVADO') AND id_cobro IS NULL AND fecha_venta BETWEEN NEW.fecha_inicio AND NEW.fecha_fin);
  SELECT v_observadas + COUNT(*) FILTER (WHERE estado = 'OBSERVADO'), v_pendientes + COUNT(*) FILTER (WHERE estado = 'POR_REVISAR')
    INTO v_observadas, v_pendientes
    FROM contabilidad.cobro_caja WHERE fecha BETWEEN NEW.fecha_inicio AND NEW.fecha_fin;
  -- Una rebaja dentro de un cobro abierto se cuenta con él.
  v_pendientes := v_pendientes + (SELECT COUNT(*) FROM contabilidad.rebaja_deuda b LEFT JOIN contabilidad.cobro_caja c USING (id_cobro)
    WHERE b.estado IN ('POR_AUTORIZAR', 'POR_REVISAR') AND b.fecha BETWEEN NEW.fecha_inicio AND NEW.fecha_fin
      AND COALESCE(c.estado, 'REVISADO') NOT IN ('POR_REVISAR', 'OBSERVADO'));
  IF v_observadas > 0 THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_declaraciones_pendientes',
      MESSAGE = format('El periodo %s tiene %s cobro(s) observado(s) que todavía no se corrigieron.', NEW.codigo, v_observadas);
  END IF;
  IF v_pendientes > 0 AND length(btrim(COALESCE(NEW.motivo_pendientes, ''))) < 3 THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_declaraciones_pendientes',
      MESSAGE = format('El periodo %s tiene %s cobro(s) por confirmar. Confírmalos o escribe por qué se cierra sin ellos.', NEW.codigo, v_pendientes);
  END IF;
  NEW.pendientes_al_cerrar := NULLIF(v_pendientes, 0);
  IF v_pendientes = 0 THEN NEW.motivo_pendientes := NULL; END IF;
  RETURN NEW;
END $fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_partida_usada_en(p_partida bigint, p_signo integer)
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT string_agg(COALESCE(
           (SELECT 'el cobro ' || c.numero FROM contabilidad.cobro_caja c WHERE c.id_transaccion = s.id_transaccion),
           (SELECT 'la rebaja ' || b.numero FROM contabilidad.rebaja_deuda b WHERE b.id_transaccion = s.id_transaccion LIMIT 1),
           (SELECT 'el castigo ' || g.numero FROM contabilidad.castigo_deuda g WHERE g.id_transaccion = s.id_transaccion),
           (SELECT 'el recibo ' || r.numero FROM contabilidad.recibo_cobro r WHERE r.id_transaccion = s.id_transaccion),
           (SELECT 'la devolución ' || v.numero FROM contabilidad.devolucion_saldo v WHERE v.id_transaccion = s.id_transaccion),
           (SELECT 'la declaración ' || d.numero FROM contabilidad.declaracion_cobro d WHERE d.id_transaccion = s.id_transaccion),
           (SELECT 'el paquete ' || q.numero FROM contabilidad.paquete_alumno q WHERE q.id_transaccion = s.id_transaccion),
           (SELECT 'el pago ' || l.numero FROM contabilidad.pago_tutor l
             WHERE s.id_transaccion IN (l.id_transaccion_devengo, l.id_transaccion_pago) LIMIT 1),
           'el asiento ' || COALESCE(n.numero, s.id_transaccion::text)), ', ' ORDER BY s.id_transaccion)
    FROM (SELECT a.id_transaccion FROM contabilidad.partida_aplicacion a JOIN contabilidad.transaccion t USING (id_transaccion)
           WHERE a.id_partida = p_partida AND sign(a.importe) = p_signo
             AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = t.id_transaccion)
           GROUP BY 1) s LEFT JOIN contabilidad.asiento_numero n USING (id_transaccion)
$fn$;

-- De cuánto era lo que originó una deuda, y cuánto se le rebajó ya. `p_sin_cobro`: el que se está corrigiendo.
CREATE OR REPLACE FUNCTION contabilidad.fn_base_de_rebaja(p_partida bigint, p_sin_cobro bigint DEFAULT NULL)
RETURNS TABLE (original numeric, rebajado numeric) LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT COALESCE(d.precio, q.precio, p.importe), COALESCE(d.rebajado, 0) + COALESCE((
           SELECT SUM(b.importe) FROM contabilidad.rebaja_deuda b WHERE b.id_partida = p.id_partida
              AND b.estado IN ('POR_AUTORIZAR', 'POR_REVISAR', 'REVISADA') AND (p_sin_cobro IS NULL OR b.id_cobro IS DISTINCT FROM p_sin_cobro)), 0)
    FROM contabilidad.partida_abierta p
    LEFT JOIN LATERAL (SELECT a.precio, a.descuento + a.por_autorizar AS rebajado FROM contabilidad.declaracion_cobro c
                         JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version)
                        WHERE c.id_transaccion = p.id_transaccion AND a.id_estudiante = p.id_estudiante) d ON true
    LEFT JOIN LATERAL (SELECT x.precio FROM contabilidad.paquete_alumno x WHERE x.id_transaccion = p.id_transaccion AND x.id_cobro IS NULL LIMIT 1) q ON true
   WHERE p.id_partida = p_partida
$fn$;

-- ── Documentos que se contradicen ────────────────────────────────────────────────────────

CREATE OR REPLACE VIEW contabilidad.v_incidencias_cobros AS
SELECT 'ASIENTO_NO_CUADRA' AS incidencia, COALESCE(n.numero, i.id_transaccion::text) AS documento,
       format('Debe %s y haber %s', i.total_debe, i.total_haber) AS detalle
  FROM contabilidad.v_asiento_integridad i LEFT JOIN contabilidad.asiento_numero n USING (id_transaccion)
 WHERE NOT i.balanceado
UNION ALL
SELECT 'CLASE_Y_DECLARACION_DISTINTAS', d.numero, format('Declaración %s, clase %s', d.estado, c.estado)
  FROM contabilidad.declaracion_cobro d JOIN servicios_educativos.cita c USING (id_cita)
 WHERE d.estado <> 'RETIRADA' AND d.origen <> 'CANCELACION_TARDIA'
   AND d.estado <> CASE c.estado WHEN 'NO_ASISTIO' THEN 'POR_CONFIRMAR' ELSE c.estado END
UNION ALL
SELECT 'RESERVA_NO_COINCIDE', d.numero, format('Declaró %s minutos y tiene %s', a.minutos, COALESCE(k.minutos, 0))
  FROM contabilidad.declaracion_cobro d
  CROSS JOIN LATERAL (SELECT CASE WHEN d.estado = 'RETIRADA' THEN 0 ELSE COALESCE(SUM(x.minutos_paquete), 0) END AS minutos
                        FROM contabilidad.declaracion_alumno x WHERE x.id_declaracion = d.id_declaracion AND x.version = d.version) a
  LEFT JOIN LATERAL (SELECT SUM(CASE m.tipo WHEN 'RESERVA' THEN m.minutos WHEN 'LIBERACION' THEN -m.minutos END) AS minutos
                       FROM contabilidad.paquete_movimiento m WHERE m.id_declaracion = d.id_declaracion) k ON true
 WHERE a.minutos <> COALESCE(k.minutos, 0)
UNION ALL
SELECT 'VALOR_DE_PAQUETE', p.numero, format('Kardex: Bs %s reservados y Bs %s usados', k.reservado, k.usado)
  FROM contabilidad.paquete_alumno p
  CROSS JOIN LATERAL (
    SELECT COALESCE(SUM(CASE WHEN m.tipo IN ('RESERVA', 'DEVOLUCION') THEN m.valor WHEN m.tipo IN ('LIBERACION', 'CONSUMO') THEN -m.valor END), 0) AS reservado,
           COALESCE(SUM(CASE WHEN m.tipo IN ('CONSUMO', 'VENCIMIENTO') THEN m.valor WHEN m.tipo IN ('DEVOLUCION', 'REACTIVACION') THEN -m.valor END), 0) AS usado
      FROM contabilidad.paquete_movimiento m WHERE m.id_paquete_alumno = p.id_paquete_alumno) k
 WHERE (k.reservado, k.usado) IS DISTINCT FROM (p.valor_reservado, p.valor_usado)
UNION ALL
-- Lo que un paquete dejó en una caja es lo que se cobró por él; anulado, nada.
SELECT 'CAJA_DE_PAQUETE', p.numero, format('Cobrado Bs %s y en caja Bs %s', p.efectivo + p.qr, k.importe)
  FROM contabilidad.paquete_alumno p
  CROSS JOIN LATERAL (SELECT COALESCE(SUM(q.efectivo + q.qr), 0) AS importe FROM contabilidad.caja_paquete q
                       WHERE q.id_paquete_alumno = p.id_paquete_alumno) k
 WHERE p.id_tienda IS NOT NULL AND k.importe <> CASE p.estado WHEN 'ANULADO' THEN 0 ELSE p.efectivo + p.qr END
UNION ALL
-- Cada parte de un pago por QR es de un documento vigente, por lo que ese documento dice.
SELECT 'QR_Y_DOCUMENTO', COALESCE(x.documento, q.documento), format('Declara Bs %s y tiene Bs %s del pago por QR', COALESCE(x.qr, 0), COALESCE(q.importe, 0))
  FROM (SELECT d.numero AS documento, SUM(a.qr) AS qr FROM contabilidad.declaracion_cobro d
          JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version)
         WHERE d.estado <> 'RETIRADA' GROUP BY d.numero HAVING SUM(a.qr) > 0
        UNION ALL SELECT p.numero, p.qr FROM contabilidad.paquete_alumno p WHERE p.estado <> 'ANULADO' AND p.qr > 0
        UNION ALL SELECT c.numero, c.qr FROM contabilidad.cobro_caja c WHERE c.estado <> 'ANULADO' AND c.qr > 0
        UNION ALL SELECT r.numero, r.qr FROM contabilidad.recibo_cobro r
         WHERE r.qr > 0 AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion t WHERE t.id_transaccion_revertida = r.id_transaccion)) x
  FULL JOIN (SELECT documento, SUM(importe) AS importe FROM contabilidad.pago_qr_parte GROUP BY documento) q USING (documento)
 WHERE x.qr IS DISTINCT FROM q.importe
UNION ALL
-- Lo que un documento dejó a favor, o devolvió, es lo que movió su asiento en la cuenta del alumno.
SELECT 'SALDO_A_FAVOR_Y_ASIENTO', x.numero, format('Dice Bs %s y movió Bs %s', x.importe, k.importe)
  FROM (SELECT d.numero, d.id_transaccion, SUM(a.queda_a_favor) AS importe FROM contabilidad.declaracion_cobro d
          JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version) WHERE d.estado = 'CONFIRMADA' AND d.id_transaccion IS NOT NULL
         GROUP BY 1, 2
        UNION ALL SELECT p.numero, p.id_transaccion, p.queda_a_favor FROM contabilidad.paquete_alumno p WHERE p.id_transaccion IS NOT NULL AND p.id_cobro IS NULL
        UNION ALL SELECT c.numero, c.id_transaccion, c.queda_a_favor + COALESCE(SUM(r.importe) FILTER (WHERE r.tipo IN ('CLASE', 'ANTICIPO')), 0)
                    FROM contabilidad.cobro_caja c JOIN contabilidad.cobro_caja_renglon r USING (id_cobro, version)
                   WHERE c.id_transaccion IS NOT NULL GROUP BY c.id_cobro
        UNION ALL SELECT r.numero, r.id_transaccion, r.queda_a_favor FROM contabilidad.recibo_cobro r) x
  CROSS JOIN LATERAL (SELECT COALESCE(SUM(b.importe), 0) AS importe FROM contabilidad.partida_abierta b
                       WHERE b.id_transaccion = x.id_transaccion AND b.entidad_tipo = 'ESTUDIANTE_A_FAVOR') k
 WHERE x.importe <> k.importe
UNION ALL
SELECT 'SALDO_A_FAVOR_Y_ASIENTO', v.numero, format('Dice Bs %s y movió Bs %s', v.importe, k.importe)
  FROM contabilidad.devolucion_saldo v
  CROSS JOIN LATERAL (SELECT COALESCE(SUM(abs(a.importe)), 0) AS importe FROM contabilidad.partida_aplicacion a
                       WHERE a.id_transaccion = v.id_transaccion) k
 WHERE v.importe <> k.importe
UNION ALL
SELECT 'CONTADOR_DE_PAQUETE', p.numero, format('Kardex: %s reservados, %s usados, %s vencidos', k.reservados, k.usados, k.vencidos)
  FROM contabilidad.paquete_alumno p
  CROSS JOIN LATERAL (
    SELECT COALESCE(SUM(CASE m.tipo WHEN 'RESERVA' THEN m.minutos WHEN 'LIBERACION' THEN -m.minutos
                             WHEN 'CONSUMO' THEN -m.minutos WHEN 'DEVOLUCION' THEN m.minutos END), 0) AS reservados,
           COALESCE(SUM(CASE m.tipo WHEN 'CONSUMO' THEN m.minutos WHEN 'DEVOLUCION' THEN -m.minutos END), 0) AS usados,
           COALESCE(SUM(CASE m.tipo WHEN 'VENCIMIENTO' THEN m.minutos WHEN 'REACTIVACION' THEN -m.minutos END), 0) AS vencidos
      FROM contabilidad.paquete_movimiento m WHERE m.id_paquete_alumno = p.id_paquete_alumno) k
 WHERE (k.reservados, k.usados, k.vencidos) IS DISTINCT FROM (p.reservados::bigint, p.usados::bigint, p.vencidos::bigint)
UNION ALL
SELECT 'ASIENTO_DISTINTO_DE_LO_DECLARADO', d.numero, format('Declarado %s, ingreso y descuento %s', a.precio - a.ajuste, m.neto)
  FROM contabilidad.declaracion_cobro d
  CROSS JOIN LATERAL (
    SELECT SUM(x.precio) AS precio,
           SUM(x.valor_paquete) - COALESCE((SELECT SUM(k.valor) FROM contabilidad.paquete_movimiento k
                                             WHERE k.id_transaccion = d.id_transaccion AND k.tipo = 'CONSUMO'), 0)
             - GREATEST(d.efectivo_recibido - SUM(x.efectivo), 0) + SUM(x.descuento) AS ajuste
      FROM contabilidad.declaracion_alumno x WHERE x.id_declaracion = d.id_declaracion AND x.version = d.version) a
  LEFT JOIN LATERAL (SELECT COALESCE(SUM(v.haber - v.debe), 0) AS neto FROM contabilidad.v_movimiento_contable v
                      WHERE v.id_transaccion = d.id_transaccion AND v.sub_tipo = 'INGRESO') m ON true
 WHERE d.estado = 'CONFIRMADA' AND a.precio - a.ajuste <> m.neto
UNION ALL
SELECT 'LIQUIDACION_Y_CUENTA', p.numero, format('%s de Bs %s con saldo Bs %s', p.estado_pago, p.total, COALESCE(s.saldo, 0))
  FROM contabilidad.pago_tutor p
  LEFT JOIN LATERAL (SELECT SUM(b.saldo) AS saldo FROM contabilidad.partida_abierta b
                      WHERE b.id_transaccion = p.id_transaccion_devengo AND b.entidad_tipo = 'TUTOR_CXP') s ON true
 WHERE p.numero IS NOT NULL AND COALESCE(s.saldo, 0) <> CASE p.estado_pago WHEN 'APROBADO' THEN p.total ELSE 0 END
UNION ALL
SELECT 'CLASE_PAGADA_SIN_CONFIRMAR', p.numero, format('Incluye la clase %s sin confirmar', c.numero)
  FROM contabilidad.pago_tutor_detalle x JOIN contabilidad.pago_tutor p USING (id_pago_tutor)
  JOIN servicios_educativos.cita c ON c.id_cita = x.id_cita
 WHERE x.vigente AND p.numero IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM contabilidad.declaracion_cobro d WHERE d.id_cita = x.id_cita AND d.estado = 'CONFIRMADA')
UNION ALL
SELECT 'CAJA_DE_MATRICULA', d.numero, format('Cobrado Bs %s y en caja Bs %s', a.importe, k.importe)
  FROM contabilidad.declaracion_cobro d
  CROSS JOIN LATERAL (SELECT CASE d.estado WHEN 'RETIRADA' THEN 0 ELSE COALESCE(SUM(x.efectivo + x.qr), 0) END AS importe
                        FROM contabilidad.declaracion_alumno x WHERE x.id_declaracion = d.id_declaracion AND x.version = d.version) a
  CROSS JOIN LATERAL (SELECT COALESCE(SUM(q.efectivo + q.qr), 0) AS importe FROM contabilidad.caja_paquete q
                       WHERE q.id_declaracion = d.id_declaracion) k
 WHERE d.id_tienda IS NOT NULL AND a.importe <> k.importe
UNION ALL
SELECT 'MATRICULA_Y_COBRO', d.numero, format('Acordado Bs %s y declarado Bs %s', i.precio - COALESCE(i.descuento_monto, 0), a.importe)
  FROM contabilidad.declaracion_cobro d JOIN servicios_educativos.inscripcion_curso i USING (id_inscripcion)
  CROSS JOIN LATERAL (SELECT SUM(x.precio - x.descuento - x.por_autorizar) AS importe
                        FROM contabilidad.declaracion_alumno x WHERE x.id_declaracion = d.id_declaracion AND x.version = d.version) a
 WHERE d.estado <> 'RETIRADA' AND i.precio - COALESCE(i.descuento_monto, 0) IS DISTINCT FROM a.importe
UNION ALL
SELECT 'CAJA_DE_COBRO', c.numero, format('Cobrado Bs %s y en caja Bs %s', c.efectivo + c.qr, k.importe)
  FROM contabilidad.cobro_caja c
  CROSS JOIN LATERAL (SELECT COALESCE(SUM(q.efectivo + q.qr), 0) AS importe FROM contabilidad.caja_paquete q WHERE q.id_cobro = c.id_cobro) k
 WHERE k.importe <> CASE WHEN c.id_tienda IS NULL OR c.estado = 'ANULADO' THEN 0 ELSE c.efectivo + c.qr END
UNION ALL
-- Lo que un cobro, una rebaja o un castigo canceló de las deudas es lo que dice el documento.
SELECT 'DOCUMENTO_Y_DEUDA', x.numero, format('Dice Bs %s y canceló Bs %s', x.importe, k.importe)
  FROM (SELECT c.numero, c.id_transaccion, COALESCE(SUM(r.importe) FILTER (WHERE r.tipo = 'DEUDA'), 0)
                 + COALESCE((SELECT SUM(b.importe) FROM contabilidad.rebaja_deuda b WHERE b.id_transaccion = c.id_transaccion), 0) AS importe
          FROM contabilidad.cobro_caja c JOIN contabilidad.cobro_caja_renglon r USING (id_cobro, version) WHERE c.id_transaccion IS NOT NULL GROUP BY c.id_cobro
        UNION ALL SELECT b.numero, b.id_transaccion, b.importe FROM contabilidad.rebaja_deuda b
         WHERE b.id_transaccion IS NOT NULL AND NOT EXISTS (SELECT 1 FROM contabilidad.cobro_caja c WHERE c.id_transaccion = b.id_transaccion)
        UNION ALL SELECT g.numero, g.id_transaccion, g.importe FROM contabilidad.castigo_deuda g WHERE g.id_transaccion IS NOT NULL) x
  CROSS JOIN LATERAL (SELECT COALESCE(SUM(a.importe), 0) AS importe FROM contabilidad.partida_aplicacion a JOIN contabilidad.partida_abierta b USING (id_partida)
                       WHERE a.id_transaccion = x.id_transaccion AND b.entidad_tipo = 'ESTUDIANTE_CXC' AND b.importe > 0) k
 WHERE x.importe <> k.importe
UNION ALL
SELECT 'DOCUMENTO_Y_DEUDA', g.numero, format('Dice Bs %s y su detalle suma Bs %s', g.importe, k.importe)
  FROM contabilidad.castigo_deuda g
  CROSS JOIN LATERAL (SELECT COALESCE(SUM(d.importe), 0) AS importe FROM contabilidad.castigo_deuda_detalle d WHERE d.id_castigo = g.id_castigo) k
 WHERE g.importe <> k.importe
UNION ALL
-- Anulado y con el asiento revertido son lo mismo.
SELECT 'DOCUMENTO_Y_ASIENTO', x.numero, CASE WHEN x.anulado THEN 'Está anulado y su asiento sigue vigente' ELSE 'Su asiento está revertido y el documento no' END
  FROM (SELECT numero, id_transaccion, estado = 'ANULADO' AS anulado FROM contabilidad.cobro_caja
        UNION ALL SELECT numero, id_transaccion, estado = 'ANULADA' FROM contabilidad.rebaja_deuda
        UNION ALL SELECT numero, id_transaccion, estado = 'ANULADO' FROM contabilidad.castigo_deuda) x
 WHERE x.id_transaccion IS NOT NULL
   AND x.anulado <> EXISTS (SELECT 1 FROM contabilidad.transaccion t WHERE t.id_transaccion_revertida = x.id_transaccion)
UNION ALL
SELECT 'PAQUETE_Y_COBRO', p.numero, format('Paquete %s, cobro %s %s', p.estado, c.numero, c.estado)
  FROM contabilidad.paquete_alumno p JOIN contabilidad.cobro_caja c USING (id_cobro)
 WHERE p.estado <> CASE WHEN c.estado = 'ANULADO' OR NOT EXISTS (SELECT 1 FROM contabilidad.cobro_caja_renglon r
                                   WHERE r.id_paquete_alumno = p.id_paquete_alumno AND r.id_cobro = c.id_cobro AND r.version = c.version) THEN 'ANULADO'
                        WHEN c.estado = 'REVISADO' THEN 'VIGENTE' WHEN c.estado = 'OBSERVADO' THEN 'OBSERVADO' ELSE 'POR_CONFIRMAR' END
UNION ALL
-- Nada se aparta por más de lo que hay.
SELECT 'APARTADO_DE_MAS', x.que, format('Hay %s y se apartó %s', x.hay, x.apartado)
  FROM (SELECT 'Deuda ' || p.id_partida AS que, p.saldo AS hay, contabilidad.fn_apartado_partida(p.id_partida) AS apartado FROM contabilidad.partida_abierta p
         WHERE p.id_partida IN (SELECT r.id_partida FROM contabilidad.cobro_caja_renglon r JOIN contabilidad.cobro_caja c USING (id_cobro, version)
                                 WHERE c.estado IN ('POR_REVISAR', 'OBSERVADO')
                                UNION SELECT b.id_partida FROM contabilidad.rebaja_deuda b WHERE b.estado = 'POR_REVISAR')
        UNION ALL
        SELECT s.nombre, s.cantidad_disponible, inventario.fn_apartado(s.id_bien) FROM inventario.v_stock_bien s
         WHERE (s.controla_inventario_loteable OR s.controla_inventario_no_loteable)
           AND s.id_bien IN (SELECT r.id_bien FROM contabilidad.cobro_caja_renglon r JOIN contabilidad.cobro_caja c USING (id_cobro, version)
                              WHERE c.estado IN ('POR_REVISAR', 'OBSERVADO'))
        UNION ALL
        SELECT 'Saldo a favor del alumno ' || c.id_estudiante, COALESCE((SELECT SUM(f.disponible) FROM contabilidad.fn_partidas_a_favor(c.id_estudiante) f), 0),
               SUM(c.saldo_a_favor)
          FROM contabilidad.cobro_caja c WHERE c.saldo_a_favor > 0 AND c.estado IN ('POR_REVISAR', 'OBSERVADO') GROUP BY c.id_estudiante) x
 WHERE x.apartado > x.hay;
