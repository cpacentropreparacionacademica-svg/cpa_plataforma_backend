-- 130_la_deuda_de_un_paquete_sin_recorrer_todas.sql
-- Propósito:
--   La pantalla de cobrar calcula, para cada paquete, qué quedaría a favor. `fn_deuda_de_paquete` (128) buscaba su renglón
--   entre las deudas de todos los cobros; ahora mira solo las de su propio cobro. El resultado es el mismo.
--
-- Datos: ninguno. Idempotente.

CREATE OR REPLACE FUNCTION contabilidad.fn_deuda_de_paquete(p_paquete bigint)
RETURNS TABLE (id_partida bigint, saldo numeric, perdonado numeric, recuperado numeric)
LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT b.id_partida, b.saldo, b.aplicado - m.dinero, k.recuperado
    FROM contabilidad.paquete_alumno q
    JOIN contabilidad.partida_abierta b ON b.id_transaccion = q.id_transaccion AND b.entidad_tipo = 'ESTUDIANTE_CXC' AND b.importe > 0
    -- Lo que entró con un cobro o un recibo, sin la rebaja que iba en el mismo cobro, y lo que bajaron las horas ya pasadas a favor.
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(a.importe), 0)
             - COALESCE((SELECT SUM(r.importe) FROM contabilidad.rebaja_deuda r JOIN contabilidad.cobro_caja c ON c.id_transaccion = r.id_transaccion
                          WHERE r.id_partida = b.id_partida AND r.estado = 'REVISADA'), 0) AS dinero
        FROM contabilidad.partida_aplicacion a JOIN contabilidad.transaccion t USING (id_transaccion)
        CROSS JOIN LATERAL (SELECT COALESCE(t.id_transaccion_revertida, t.id_transaccion) AS id) o
       WHERE a.id_partida = b.id_partida
         AND (EXISTS (SELECT 1 FROM contabilidad.cobro_caja c WHERE c.id_transaccion = o.id)
           OR EXISTS (SELECT 1 FROM contabilidad.recibo_cobro c WHERE c.id_transaccion = o.id)
           OR EXISTS (SELECT 1 FROM contabilidad.horas_a_favor h WHERE h.id_transaccion = o.id))) m
    -- Lo castigado que al final pagó. Si el castigo era de varias deudas, solo lo que por fuerza es de esta.
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(GREATEST(p.pagado - (g.importe - d.importe), 0)), 0) AS recuperado
        FROM contabilidad.castigo_deuda_detalle d JOIN contabilidad.castigo_deuda g USING (id_castigo)
        CROSS JOIN LATERAL (SELECT COALESCE(SUM(r.importe), 0) AS pagado FROM contabilidad.cobro_caja_renglon r
                              JOIN contabilidad.cobro_caja c USING (id_cobro, version) WHERE r.id_castigo = g.id_castigo AND c.estado = 'REVISADO') p
       WHERE d.id_partida = b.id_partida AND g.estado = 'APROBADO') k
   WHERE q.id_paquete_alumno = p_paquete AND q.debe > 0
     -- Un cobro deja una deuda por renglón que debe, en el mismo orden (114): la de este paquete ocupa el lugar de su renglón.
     AND (q.id_cobro IS NULL OR (SELECT COUNT(*) FROM contabilidad.partida_abierta x WHERE x.id_transaccion = b.id_transaccion
              AND x.entidad_tipo = 'ESTUDIANTE_CXC' AND x.importe > 0 AND x.id_movimiento <= b.id_movimiento)
          = (SELECT COUNT(*) FROM contabilidad.cobro_caja_renglon s JOIN contabilidad.cobro_caja c USING (id_cobro, version)
               JOIN contabilidad.cobro_caja_renglon r ON (r.id_cobro, r.version) = (s.id_cobro, s.version) AND r.orden <= s.orden
               LEFT JOIN contabilidad.paquete_alumno p ON p.id_paquete_alumno = r.id_paquete_alumno
              WHERE s.id_cobro = q.id_cobro AND s.id_paquete_alumno = q.id_paquete_alumno AND COALESCE(p.debe, r.debe) > 0))
$fn$;
