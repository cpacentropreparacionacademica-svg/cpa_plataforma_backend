-- 128_solo_lo_pagado_queda_a_favor.sql
-- Propósito:
--   Al pasar a favor las horas que quedan de un paquete (126), solo queda a favor lo que se pagó por ellas. Lo que se
--   perdonó, con una rebaja o un castigo, baja lo que valen y no se devuelve.
--
-- Reglas:
--   * `valor` es lo que costaron las horas: `a_deuda` + `perdonado` + lo que queda a favor.
--   * Es dinero lo que entró con un cobro o un recibo con check. Lo demás que bajó la deuda se perdonó.
--   * Mientras haya horas a favor, lo que las respalda no se deshace: `v_horas_a_favor_sin_respaldo` queda vacía.
--   * Lo que se perdonó de unas horas ya entregadas no se vuelve a cobrar.
--
-- Datos: no modifica filas. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.horas_a_favor'], 'ACCESS EXCLUSIVE');

ALTER TABLE contabilidad.horas_a_favor
  ADD COLUMN IF NOT EXISTS perdonado numeric(12,2) NOT NULL DEFAULT 0,
  DROP CONSTRAINT IF EXISTS ck_horas_a_favor_perdonado;
ALTER TABLE contabilidad.horas_a_favor ADD CONSTRAINT ck_horas_a_favor_perdonado
  CHECK (perdonado >= 0 AND COALESCE(a_deuda, 0) + perdonado <= valor);
COMMENT ON COLUMN contabilidad.horas_a_favor.perdonado IS 'De ese valor, cuánto se había rebajado o castigado. No es dinero: ni baja deuda ni queda a favor.';

-- La de la 126, con `perdonado` entre lo que se escribe al dar el check y después no cambia.
CREATE OR REPLACE FUNCTION contabilidad.fn_horas_a_favor_antes()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  c_libre constant text[] := ARRAY['estado', 'resuelto_por', 'resuelto_en', 'resuelto_motivo', 'fecha', 'a_deuda', 'perdonado', 'id_transaccion',
    'motivo_anulacion', 'fecha_modificacion', 'version_registro', 'id_usuario_modificacion'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_historial_inmutable', MESSAGE = 'Este documento no se borra: se rechaza o se anula.';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.estado = 'PROPUESTO' THEN RETURN NEW; END IF;
  ELSIF to_jsonb(NEW) - c_libre = to_jsonb(OLD) - c_libre
     AND (OLD.estado, NEW.estado) IN (('PROPUESTO', 'APROBADO'), ('PROPUESTO', 'RECHAZADO'), ('APROBADO', 'ANULADO'))
     AND (OLD.id_transaccion IS NULL
          OR (NEW.id_transaccion, NEW.a_deuda, NEW.perdonado, NEW.fecha) = (OLD.id_transaccion, OLD.a_deuda, OLD.perdonado, OLD.fecha)) THEN
    NEW.version_registro := OLD.version_registro + 1;
    NEW.fecha_modificacion := now();
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_horas_a_favor_transicion',
    MESSAGE = format('El documento %s ya no está propuesto.', NEW.numero);
END $fn$;

-- La deuda que dejó un paquete al venderse, y cuánto de ella bajó sin que entrara dinero. Sin fila: se pagó entero.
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
   WHERE q.id_paquete_alumno = p_paquete
     -- Un cobro deja una deuda por renglón: la de este paquete es la de su renglón.
     AND (q.id_cobro IS NULL OR EXISTS (SELECT 1 FROM contabilidad.v_deuda_de_cobro v JOIN contabilidad.cobro_caja_renglon r USING (id_renglon)
            WHERE v.id_transaccion = q.id_transaccion AND v.id_partida = b.id_partida AND r.id_paquete_alumno = q.id_paquete_alumno))
$fn$;
COMMENT ON FUNCTION contabilidad.fn_deuda_de_paquete(bigint) IS
  'La deuda de un paquete: lo que falta, lo que se perdonó y lo que se recuperó de lo castigado. Un ajuste a mano cuenta como perdonado.';

-- Horas que quedaron a favor con dinero que ya no está, o con un perdón que se deshizo.
CREATE OR REPLACE VIEW contabilidad.v_horas_a_favor_sin_respaldo AS
SELECT h.id_paquete_alumno, h.numeros, h.a_favor, d.saldo, d.perdonado, d.recuperado
  FROM (SELECT id_paquete_alumno, string_agg(numero, ', ' ORDER BY id_horas_a_favor) AS numeros, SUM(perdonado) AS perdonado,
               SUM(valor) AS valor, SUM(a_deuda) AS a_deuda, SUM(valor - a_deuda - perdonado) AS a_favor
          FROM contabilidad.horas_a_favor WHERE estado = 'APROBADO' GROUP BY 1) h
  CROSS JOIN LATERAL contabilidad.fn_deuda_de_paquete(h.id_paquete_alumno) d
 WHERE h.perdonado > d.perdonado
    OR (h.a_favor > 0 AND d.saldo + d.perdonado - d.recuperado + h.a_deuda + h.a_favor > h.valor);
COMMENT ON VIEW contabilidad.v_horas_a_favor_sin_respaldo IS 'Siempre vacía. Se mira al deshacer cualquier asiento que tocó la deuda de un paquete.';

-- De un castigo, lo que ya no se cobra: eran horas que el alumno entregó.
CREATE OR REPLACE FUNCTION contabilidad.fn_castigo_entregado(p_castigo bigint)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT COALESCE(SUM(LEAST(d.importe, h.perdonado)), 0)
    FROM contabilidad.castigo_deuda_detalle d
    JOIN (SELECT x.id_partida, SUM(h.perdonado) AS perdonado FROM contabilidad.horas_a_favor h
            CROSS JOIN LATERAL contabilidad.fn_deuda_de_paquete(h.id_paquete_alumno) x
           WHERE h.estado = 'APROBADO' AND h.perdonado > 0
             AND h.id_estudiante = (SELECT g.id_estudiante FROM contabilidad.castigo_deuda g WHERE g.id_castigo = p_castigo)
           GROUP BY 1) h USING (id_partida)
   WHERE d.id_castigo = p_castigo
$fn$;
