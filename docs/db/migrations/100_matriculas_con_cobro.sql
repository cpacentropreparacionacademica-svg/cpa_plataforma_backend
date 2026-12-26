-- 100_matriculas_con_cobro.sql
-- Propósito:
--   Matricular en un curso genera su cobro, por el mismo circuito que una clase: se declara (`DC-`), lo
--   confirma contabilidad, nace el asiento y lo que se debe aparece en «Deudas de alumnos».
--
--   * Una declaración es de una clase o de una matrícula, nunca de las dos. La de matrícula no tiene tutor.
--   * Una matrícula tiene un solo cobro vivo. Anularla lo retira y conserva su número.
--   * El precio acordado y su rebaja viven en la matrícula, con el mismo límite y la misma
--     autorización que las clases (078).
--   * El efectivo de una matrícula que no coincide no se confirma: se observa. No hay un tutor a quien
--     anotarle la diferencia.
--   * Si cobró alguien que cierra caja, lo cobrado entra en su caja, como un paquete (071).
--
-- Datos: no cobra nada. Las matrículas anteriores quedan sin cobro registrado hasta que alguien decida.
-- Idempotente.

-- Las tablas y el turno de la agenda, juntos o nada (como en la 072).
DO $do$
DECLARE
  v_limite constant timestamptz := clock_timestamp() + interval '40 seconds';
BEGIN
  LOOP
    BEGIN
      PERFORM infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.inscripcion_curso',
        'contabilidad.declaracion_cobro', 'contabilidad.caja_paquete', 'contabilidad.configuracion_cuenta_operativa'],
        'ACCESS EXCLUSIVE');
      IF pg_try_advisory_xact_lock(6001, 1) THEN EXIT; END IF;
      RAISE EXCEPTION USING ERRCODE = '55P03', MESSAGE = 'La agenda está ocupada.';
    EXCEPTION WHEN lock_not_available THEN
      IF clock_timestamp() > v_limite THEN RAISE; END IF;
    END;
    PERFORM pg_sleep(0.05 + random() * 0.2);
  END LOOP;
END $do$;

-- ── El precio acordado de cada matrícula ─────────────────────────────────────────────────

ALTER TABLE servicios_educativos.inscripcion_curso
  ADD COLUMN IF NOT EXISTS precio numeric(12,2) CHECK (precio >= 0),
  ADD COLUMN IF NOT EXISTS descuento_monto numeric(12,2) CHECK (descuento_monto > 0),
  ADD COLUMN IF NOT EXISTS descuento_motivo varchar(200),
  ADD COLUMN IF NOT EXISTS descuento_motivo_codigo varchar(40) REFERENCES servicios_educativos.motivo_rebaja (codigo),
  ADD COLUMN IF NOT EXISTS descuento_por bigint,
  ADD COLUMN IF NOT EXISTS descuento_en timestamptz,
  ADD COLUMN IF NOT EXISTS descuento_por_autorizar numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS descuento_autorizado numeric(12,2) CHECK (descuento_autorizado >= 0),
  ADD COLUMN IF NOT EXISTS descuento_rechazado numeric(12,2) CHECK (descuento_rechazado > 0),
  ADD COLUMN IF NOT EXISTS descuento_resuelto_por bigint,
  ADD COLUMN IF NOT EXISTS descuento_resuelto_en timestamptz,
  ADD COLUMN IF NOT EXISTS descuento_resuelto_motivo varchar(200),
  ADD COLUMN IF NOT EXISTS sin_cobro_motivo varchar(200),
  ADD COLUMN IF NOT EXISTS sin_cobro_por bigint,
  ADD COLUMN IF NOT EXISTS sin_cobro_en timestamptz;
ALTER TABLE servicios_educativos.inscripcion_curso
  DROP CONSTRAINT IF EXISTS ck_inscripcion_curso_rebaja,
  DROP CONSTRAINT IF EXISTS ck_inscripcion_curso_sin_cobro;
ALTER TABLE servicios_educativos.inscripcion_curso
  ADD CONSTRAINT ck_inscripcion_curso_rebaja CHECK (
    descuento_por_autorizar BETWEEN 0 AND COALESCE(descuento_monto, 0) AND COALESCE(descuento_monto, 0) <= COALESCE(precio, 0)
    AND (descuento_monto IS NULL OR (btrim(descuento_motivo) <> '' AND descuento_por IS NOT NULL))),
  ADD CONSTRAINT ck_inscripcion_curso_sin_cobro CHECK (num_nonnulls(sin_cobro_motivo, sin_cobro_por, sin_cobro_en) IN (0, 3));
COMMENT ON COLUMN servicios_educativos.inscripcion_curso.precio IS
  'Precio del curso el día en que se registró su cobro. Nulo: todavía sin cobro registrado.';
COMMENT ON COLUMN servicios_educativos.inscripcion_curso.descuento_monto IS
  'Rebaja sobre ese precio. Incluye lo que está por autorizar.';
COMMENT ON COLUMN servicios_educativos.inscripcion_curso.sin_cobro_motivo IS
  'Por qué se decidió que esta matrícula no se cobra. Registrar su cobro lo borra.';

-- ── La declaración puede ser de una matrícula ────────────────────────────────────────────

ALTER TABLE contabilidad.declaracion_cobro
  ALTER COLUMN id_cita DROP NOT NULL,
  ALTER COLUMN id_tutor DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS id_inscripcion bigint REFERENCES servicios_educativos.inscripcion_curso (id_inscripcion),
  ADD COLUMN IF NOT EXISTS id_tienda bigint REFERENCES infraestructura.tienda (id_tienda),
  DROP CONSTRAINT IF EXISTS declaracion_cobro_origen_check,
  DROP CONSTRAINT IF EXISTS ck_declaracion_documento;
ALTER TABLE contabilidad.declaracion_cobro
  ADD CONSTRAINT declaracion_cobro_origen_check
    CHECK (origen = ANY (ARRAY['CLASE', 'FALTA', 'CANCELACION_TARDIA', 'MATRICULA']::text[])),
  ADD CONSTRAINT ck_declaracion_documento CHECK (CASE WHEN origen = 'MATRICULA'
    THEN id_inscripcion IS NOT NULL AND num_nonnulls(id_cita, id_tutor) = 0
    ELSE num_nonnulls(id_cita, id_tutor) = 2 AND num_nonnulls(id_inscripcion, id_tienda) = 0 END);
COMMENT ON TABLE contabilidad.declaracion_cobro IS
  'Lo cobrado en una clase según el tutor, o en una matrícula según quien matriculó, hasta que contabilidad lo confirma. Es una propuesta: no es un asiento.';
COMMENT ON COLUMN contabilidad.declaracion_cobro.id_tienda IS
  'En qué caja entró lo cobrado por una matrícula. Vacío: quien cobró lo entrega a contabilidad.';
CREATE UNIQUE INDEX IF NOT EXISTS ux_declaracion_por_inscripcion
  ON contabilidad.declaracion_cobro (id_inscripcion) WHERE estado <> 'RETIRADA';

CREATE OR REPLACE FUNCTION contabilidad.fn_declaracion_antes()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_historial_inmutable',
      MESSAGE = 'Una declaración de cobro no se borra.';
  END IF;
  NEW.version_registro := OLD.version_registro + 1;
  NEW.fecha_modificacion := now();
  IF (NEW.numero, NEW.id_cita, NEW.fecha, NEW.id_tutor, NEW.id_inscripcion, NEW.id_tienda)
       IS DISTINCT FROM (OLD.numero, OLD.id_cita, OLD.fecha, OLD.id_tutor, OLD.id_inscripcion, OLD.id_tienda)
     OR NEW.version NOT IN (OLD.version, OLD.version + 1) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_declaracion_transicion',
      MESSAGE = 'El número, la clase o matrícula y la fecha de una declaración no cambian.';
  END IF;
  IF (OLD.estado, NEW.estado) NOT IN (
       ('POR_CONFIRMAR', 'POR_CONFIRMAR'), ('POR_CONFIRMAR', 'OBSERVADA'), ('POR_CONFIRMAR', 'CONFIRMADA'), ('POR_CONFIRMAR', 'RETIRADA'),
       ('OBSERVADA', 'OBSERVADA'), ('OBSERVADA', 'POR_CONFIRMAR'), ('OBSERVADA', 'CONFIRMADA'), ('OBSERVADA', 'RETIRADA'),
       ('CONFIRMADA', 'POR_CONFIRMAR'))
     OR (OLD.estado = 'CONFIRMADA' AND OLD.id_transaccion IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM contabilidad.transaccion r WHERE r.id_transaccion_revertida = OLD.id_transaccion)) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_declaracion_transicion',
      MESSAGE = CASE WHEN OLD.estado = 'CONFIRMADA' THEN 'Lo confirmado solo vuelve atrás anulando su asiento.'
                     ELSE format('Una declaración %s no puede pasar a %s.', lower(replace(OLD.estado, '_', ' ')), lower(replace(NEW.estado, '_', ' '))) END;
  END IF;
  RETURN NEW;
END $fn$;

-- En una matrícula el efectivo contado tiene que ser el declarado.
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_contado()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_efectivo numeric;
  v_qr numeric;
BEGIN
  SELECT COALESCE(SUM(a.efectivo), 0), COALESCE(SUM(a.qr), 0) INTO v_efectivo, v_qr
    FROM contabilidad.declaracion_alumno a WHERE a.id_declaracion = NEW.id_declaracion AND a.version = NEW.version;
  IF NEW.qr_recibido <> v_qr THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_declaracion_qr',
      MESSAGE = format('Se declararon Bs %s por QR y se contaron Bs %s: la declaración no se confirma.', v_qr, NEW.qr_recibido);
  END IF;
  IF NEW.efectivo_recibido <> v_efectivo AND NEW.origen = 'MATRICULA' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_declaracion_efectivo_matricula',
      MESSAGE = format('Se declararon Bs %s en efectivo y se contaron Bs %s: observa el cobro para que se corrija.', v_efectivo, NEW.efectivo_recibido);
  END IF;
  IF NEW.efectivo_recibido <> v_efectivo AND NEW.motivo_diferencia IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_declaracion_motivo_diferencia',
      MESSAGE = format('Se declararon Bs %s en efectivo y se contaron Bs %s: escribe por qué.', v_efectivo, NEW.efectivo_recibido);
  END IF;
  RETURN NEW;
END $fn$;

-- Lo que apartan las matrículas también cuenta. Se excluye la propia declaración, no su clase.
CREATE OR REPLACE FUNCTION contabilidad.fn_saldo_a_favor_sin(p_estudiante bigint, p_fecha date, p_declaracion bigint)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT GREATEST(
    COALESCE((SELECT SUM(p.disponible) FROM contabilidad.fn_partidas_a_favor(p_estudiante) p WHERE p.fecha <= p_fecha), 0)
    - COALESCE((SELECT SUM(a.saldo_a_favor) FROM contabilidad.declaracion_alumno a
                  JOIN contabilidad.declaracion_cobro d USING (id_declaracion, version)
                 WHERE a.id_estudiante = p_estudiante AND a.saldo_a_favor > 0 AND d.estado IN ('POR_CONFIRMAR', 'OBSERVADA')
                   AND d.id_declaracion IS DISTINCT FROM p_declaracion), 0), 0)::numeric(12,2)
$fn$;
-- Igual, sin contar una clase. Repite la consulta: el calendario la llama por cada alumno y anidarla la hace tres veces más lenta.
CREATE OR REPLACE FUNCTION contabilidad.fn_saldo_a_favor(p_estudiante bigint, p_fecha date, p_cita bigint DEFAULT NULL)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT GREATEST(
    COALESCE((SELECT SUM(p.disponible) FROM contabilidad.fn_partidas_a_favor(p_estudiante) p WHERE p.fecha <= p_fecha), 0)
    - COALESCE((SELECT SUM(a.saldo_a_favor) FROM contabilidad.declaracion_alumno a
                  JOIN contabilidad.declaracion_cobro d USING (id_declaracion, version)
                 WHERE a.id_estudiante = p_estudiante AND a.saldo_a_favor > 0 AND d.estado IN ('POR_CONFIRMAR', 'OBSERVADA')
                   AND (p_cita IS NULL OR d.id_cita IS DISTINCT FROM p_cita)), 0), 0)::numeric(12,2)
$fn$;

-- ── Una matrícula con cobro no se edita por fuera ────────────────────────────────────────

CREATE OR REPLACE FUNCTION servicios_educativos.fn_proteger_matricula()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_numero text;
BEGIN
  -- El precio, la rebaja y la decisión de no cobrar solo los escribe el proceso de matrícula.
  IF TG_OP <> 'DELETE' AND COALESCE(current_setting('cpa.matricula_motor', true), '') <> 'si' AND (CASE TG_OP
       WHEN 'INSERT' THEN num_nonnulls(NEW.precio, NEW.descuento_monto, NEW.sin_cobro_motivo) > 0
       ELSE (NEW.precio, NEW.descuento_monto, NEW.descuento_motivo, NEW.descuento_motivo_codigo, NEW.descuento_por,
                 NEW.descuento_en, NEW.descuento_por_autorizar, NEW.descuento_autorizado, NEW.descuento_rechazado,
                 NEW.descuento_resuelto_por, NEW.descuento_resuelto_en, NEW.descuento_resuelto_motivo,
                 NEW.sin_cobro_motivo, NEW.sin_cobro_por, NEW.sin_cobro_en)
            IS DISTINCT FROM
            (OLD.precio, OLD.descuento_monto, OLD.descuento_motivo, OLD.descuento_motivo_codigo, OLD.descuento_por,
                 OLD.descuento_en, OLD.descuento_por_autorizar, OLD.descuento_autorizado, OLD.descuento_rechazado,
                 OLD.descuento_resuelto_por, OLD.descuento_resuelto_en, OLD.descuento_resuelto_motivo,
                 OLD.sin_cobro_motivo, OLD.sin_cobro_por, OLD.sin_cobro_en) END) THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_matricula_con_cobro',
      MESSAGE = 'El precio y el cobro de una matrícula se cambian desde la matrícula, no editando sus datos.';
  END IF;
  IF TG_OP = 'INSERT' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND (NEW.id_estudiante, NEW.id_curso_version) IS NOT DISTINCT FROM (OLD.id_estudiante, OLD.id_curso_version)
     AND (lower(COALESCE(NEW.estado_registro, 'activo')) = 'activo' OR lower(COALESCE(OLD.estado_registro, 'activo')) <> 'activo') THEN
    RETURN NEW;
  END IF;
  SELECT d.numero INTO v_numero FROM contabilidad.declaracion_cobro d
   WHERE d.id_inscripcion = OLD.id_inscripcion AND d.estado <> 'RETIRADA';
  IF v_numero IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '55000', CONSTRAINT = 'ck_matricula_con_cobro',
      MESSAGE = format('Esta matrícula tiene el cobro %s: anúlala desde la matrícula para que también se deshaga su cobro.', v_numero);
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $fn$;
CREATE OR REPLACE TRIGGER trg_proteger_matricula BEFORE INSERT OR UPDATE OR DELETE ON servicios_educativos.inscripcion_curso
  FOR EACH ROW EXECUTE FUNCTION servicios_educativos.fn_proteger_matricula();

-- ── La caja de quien matriculó ───────────────────────────────────────────────────────────

ALTER TABLE contabilidad.caja_paquete
  ALTER COLUMN id_paquete_alumno DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS id_declaracion bigint REFERENCES contabilidad.declaracion_cobro (id_declaracion),
  DROP CONSTRAINT IF EXISTS ck_caja_paquete_documento;
ALTER TABLE contabilidad.caja_paquete
  ADD CONSTRAINT ck_caja_paquete_documento CHECK (num_nonnulls(id_paquete_alumno, id_declaracion) = 1);
COMMENT ON COLUMN contabilidad.caja_paquete.id_declaracion IS 'El cobro de una matrícula, en vez de un paquete.';
CREATE INDEX IF NOT EXISTS ix_caja_paquete_declaracion ON contabilidad.caja_paquete (id_declaracion) WHERE id_declaracion IS NOT NULL;

-- ── Su cuenta de ingreso ─────────────────────────────────────────────────────────────────

INSERT INTO contabilidad.configuracion_cuenta_operativa (codigo, nombre, descripcion, id_cuenta, es_obligatoria, por_confirmar)
SELECT 'INGRESO_MATRICULA_CURSO', 'Ingreso por matrículas de cursos', 'Precio de cada matrícula al confirmar su cobro.', c.id_cuenta, true, true
  FROM contabilidad.cuenta c WHERE c.codigo = '4.1.02.001'
ON CONFLICT (codigo) DO NOTHING;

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
 WHERE d.estado <> 'RETIRADA' AND i.precio - COALESCE(i.descuento_monto, 0) IS DISTINCT FROM a.importe;
