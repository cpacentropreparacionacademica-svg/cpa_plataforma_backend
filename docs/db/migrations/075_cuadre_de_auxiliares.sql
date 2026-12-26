-- 075_cuadre_de_auxiliares.sql
-- Propósito:
--   La consulta que demuestra que los auxiliares y el mayor coinciden, y la que busca documentos
--   que se contradigan entre sí. Los controles de las migraciones 070 a 073 impiden que
--   ocurra; esto lo comprueba por otro camino, sumando de nuevo desde los asientos y desde los documentos.
-- Solo crea vistas. Idempotente.

CREATE OR REPLACE VIEW contabilidad.v_cuadre_auxiliares AS
WITH titulares AS (
  SELECT DISTINCT ON (a.id_cuenta) a.id_cuenta, a.entidad_tipo, a.id_persona_estudiante AS id_estudiante, a.id_persona_tutor AS id_tutor
    FROM contabilidad.cuenta_asignacion a
   WHERE a.entidad_tipo IN ('ESTUDIANTE_CXC', 'ESTUDIANTE_A_FAVOR', 'ESTUDIANTE_PAQUETE_DIFERIDO', 'TUTOR_CXC', 'TUTOR_CXP')
     AND num_nonnulls(a.id_persona_estudiante, a.id_persona_tutor) = 1
   ORDER BY a.id_cuenta, a.prioridad, a.id_cuenta_asignacion),
mayor AS (
  SELECT m.id_cuenta, SUM(m.saldo_natural) AS saldo FROM contabilidad.v_movimiento_contable m GROUP BY m.id_cuenta),
partidas AS (
  -- Desde cada importe y cada aplicación, no desde el saldo guardado.
  SELECT p.id_cuenta, SUM(p.importe - COALESCE((SELECT SUM(a.importe) FROM contabilidad.partida_aplicacion a WHERE a.id_partida = p.id_partida), 0)) AS saldo
    FROM contabilidad.partida_abierta p GROUP BY p.id_cuenta),
paquetes AS (
  -- Desde el kardex, no desde los contadores.
  SELECT p.id_estudiante, SUM(p.precio - COALESCE((
           SELECT SUM(CASE WHEN k.tipo IN ('CONSUMO', 'VENCIMIENTO') THEN k.valor WHEN k.tipo IN ('DEVOLUCION', 'REACTIVACION') THEN -k.valor END)
             FROM contabilidad.paquete_movimiento k WHERE k.id_paquete_alumno = p.id_paquete_alumno), 0)) AS saldo
    FROM contabilidad.paquete_alumno p WHERE p.estado = 'VIGENTE' GROUP BY p.id_estudiante)
SELECT t.entidad_tipo, c.id_cuenta, c.codigo, c.nombre_cuenta AS nombre, t.id_estudiante, t.id_tutor,
       COALESCE(m.saldo, 0) AS mayor,
       CASE WHEN t.entidad_tipo = 'ESTUDIANTE_PAQUETE_DIFERIDO' THEN COALESCE(q.saldo, 0) + COALESCE(s.importe, 0)
            ELSE COALESCE(p.saldo, 0) END AS auxiliar,
       CASE WHEN t.entidad_tipo = 'ESTUDIANTE_PAQUETE_DIFERIDO' THEN COALESCE(s.importe, 0) END AS prepago_sin_horas,
       COALESCE(m.saldo, 0) - CASE WHEN t.entidad_tipo = 'ESTUDIANTE_PAQUETE_DIFERIDO' THEN COALESCE(q.saldo, 0) + COALESCE(s.importe, 0)
                                   ELSE COALESCE(p.saldo, 0) END AS diferencia
  FROM titulares t
  JOIN contabilidad.cuenta c USING (id_cuenta)
  LEFT JOIN mayor m USING (id_cuenta)
  LEFT JOIN partidas p USING (id_cuenta)
  LEFT JOIN contabilidad.prepago_sin_horas s USING (id_cuenta)
  LEFT JOIN paquetes q ON q.id_estudiante = t.id_estudiante AND t.entidad_tipo = 'ESTUDIANTE_PAQUETE_DIFERIDO'
UNION ALL
-- Saldos en cuentas de estos grupos que no son de nadie: no hay documento que los explique.
SELECT 'SIN_TITULAR', c.id_cuenta, c.codigo, c.nombre_cuenta, NULL, NULL, m.saldo, 0, NULL, m.saldo
  FROM contabilidad.cuenta c JOIN contabilidad.grupo_cuenta g USING (id_grupo_cuenta) JOIN mayor m USING (id_cuenta)
 WHERE g.codigo IN ('1.1.02.01', '2.1.03', '2.1.06', '2.1.07') AND m.saldo <> 0 AND c.id_cuenta NOT IN (SELECT id_cuenta FROM titulares);
COMMENT ON VIEW contabilidad.v_cuadre_auxiliares IS
  'Una fila por cuenta de alumno o tutor. `diferencia` debe ser 0. SIN_TITULAR: saldo que nadie respalda.';

-- Cada fila es un documento que se contradice con otro. Debe estar vacía.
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
        UNION ALL SELECT p.numero, p.id_transaccion, p.queda_a_favor FROM contabilidad.paquete_alumno p WHERE p.id_transaccion IS NOT NULL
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
   AND NOT EXISTS (SELECT 1 FROM contabilidad.declaracion_cobro d WHERE d.id_cita = x.id_cita AND d.estado = 'CONFIRMADA');
COMMENT ON VIEW contabilidad.v_incidencias_cobros IS 'Documentos de cobro que se contradicen. Debe estar vacía.';
