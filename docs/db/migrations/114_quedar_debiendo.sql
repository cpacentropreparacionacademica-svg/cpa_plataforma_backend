-- 114_quedar_debiendo.sql
-- Propósito:
--   Dejar algo por cobrar desde el cobro de ventanilla (106): además de un paquete, un producto o un cargo
--   escrito a mano. Un cargo es algo que no está en el catálogo (`OTRO`) o una deuda de antes del
--   sistema (`ANTERIOR`).
--
-- Reglas:
--   * Cada renglón dice cuánto de él queda debiendo. Con el check, cada uno es su propia deuda.
--   * Una deuda anterior no es un ingreso: pasa de la cuenta general de clientes, que no tiene alumno, a la
--     cuenta del alumno. El total por cobrar no cambia.
--   * Los días se cuentan desde que se debe (`fecha_origen`), no desde que se anotó. El asiento lleva la fecha
--     del cobro: un mes cerrado no se toca.
--   * Un check que no lleva a los libros toda la deuda del cobro se rechaza entero.
--   * Hasta el check la deuda no está en los libros. `v_deuda_por_revisar` la muestra aparte.
--
-- Datos: solo agrega. Los cobros que ya existen no cambian, y el programa anterior sigue pudiendo cobrar.
-- Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.cobro_caja', 'contabilidad.cobro_caja_renglon',
  'contabilidad.configuracion_cuenta_operativa'], 'ACCESS EXCLUSIVE');

ALTER TABLE contabilidad.cobro_caja_renglon
  ADD COLUMN IF NOT EXISTS clase_cargo varchar(10) CHECK (clase_cargo IN ('OTRO', 'ANTERIOR')),
  ADD COLUMN IF NOT EXISTS fecha_origen date,
  ADD COLUMN IF NOT EXISTS debe numeric(12,2),
  DROP CONSTRAINT IF EXISTS cobro_caja_renglon_tipo_check,
  DROP CONSTRAINT IF EXISTS ck_cobro_renglon_tipo,
  DROP CONSTRAINT IF EXISTS ck_cobro_renglon_cargo,
  DROP CONSTRAINT IF EXISTS ck_cobro_renglon_debe;
ALTER TABLE contabilidad.cobro_caja_renglon
  ADD CONSTRAINT cobro_caja_renglon_tipo_check CHECK (tipo IN ('DEUDA', 'CLASE', 'ANTICIPO', 'PAQUETE', 'PRODUCTO', 'CASTIGADA', 'CARGO')),
  ADD CONSTRAINT ck_cobro_renglon_tipo CHECK (num_nonnulls(id_partida, id_cita, id_paquete_alumno, id_bien, id_castigo) = (tipo NOT IN ('ANTICIPO', 'CARGO'))::int
    AND CASE tipo WHEN 'DEUDA' THEN id_partida IS NOT NULL WHEN 'CLASE' THEN id_cita IS NOT NULL
                  WHEN 'PAQUETE' THEN id_paquete_alumno IS NOT NULL WHEN 'CASTIGADA' THEN id_castigo IS NOT NULL
                  WHEN 'PRODUCTO' THEN id_bien IS NOT NULL ELSE true END),
  ADD CONSTRAINT ck_cobro_renglon_cargo CHECK ((tipo = 'CARGO') = (clase_cargo IS NOT NULL) AND (tipo = 'CARGO' OR fecha_origen IS NULL)),
  ADD CONSTRAINT ck_cobro_renglon_debe CHECK (debe IS NULL OR (tipo IN ('PRODUCTO', 'CARGO') AND debe BETWEEN 0 AND importe));
COMMENT ON COLUMN contabilidad.cobro_caja_renglon.clase_cargo IS 'OTRO: algo fuera del catálogo, es un ingreso. ANTERIOR: lo que ya debía antes del sistema, no lo es.';
COMMENT ON COLUMN contabilidad.cobro_caja_renglon.fecha_origen IS 'Desde cuándo debe un cargo. Vacío: desde el día del cobro.';
COMMENT ON COLUMN contabilidad.cobro_caja_renglon.debe IS 'Qué parte del importe quedó debiendo. La de un paquete está en el paquete.';

-- Al terminar, los renglones suman el total y lo que queda debiendo.
CREATE OR REPLACE FUNCTION contabilidad.fn_cobro_completo()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  c contabilidad.cobro_caja;
  v_total numeric;
  v_debe numeric;
  v_sin_alumno boolean;
  v_futuro boolean;
BEGIN
  SELECT * INTO c FROM contabilidad.cobro_caja WHERE id_cobro = NEW.id_cobro;
  SELECT COALESCE(SUM(r.importe), 0), COALESCE(SUM(COALESCE(p.debe, r.debe)), 0),
         COALESCE(bool_or(r.tipo <> 'PRODUCTO'), false) AND c.id_estudiante IS NULL, COALESCE(bool_or(r.fecha_origen > c.fecha), false)
    INTO v_total, v_debe, v_sin_alumno, v_futuro
    FROM contabilidad.cobro_caja_renglon r LEFT JOIN contabilidad.paquete_alumno p USING (id_paquete_alumno)
   WHERE r.id_cobro = c.id_cobro AND r.version = c.version;
  IF v_total <> c.total OR v_debe <> c.debe OR v_sin_alumno OR v_futuro THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_cobro_renglones',
      MESSAGE = format('Los renglones del cobro %s suman Bs %s y el cobro dice Bs %s. No se guardó nada.', c.numero, v_total, c.total);
  END IF;
  RETURN NULL;
END $fn$;

-- El check deja en los libros justo lo que el cobro dice que quedó debiendo. La versión anterior del servidor no
-- conoce los cargos: les hacía un asiento sin ellos, que cuadra, y la deuda se perdía.
CREATE OR REPLACE FUNCTION contabilidad.fn_cobro_deja_su_deuda()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_libros numeric;
BEGIN
  SELECT COALESCE(SUM(p.importe), 0)::numeric(14,2) INTO v_libros FROM contabilidad.partida_abierta p
   WHERE p.id_transaccion = NEW.id_transaccion AND p.entidad_tipo = 'ESTUDIANTE_CXC' AND p.importe > 0;
  IF v_libros <> NEW.debe THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_cobro_deja_su_deuda',
      MESSAGE = format('El cobro %s deja debiendo Bs %s y su asiento lleva Bs %s. No se guardó nada: vuelve a intentarlo en unos minutos.',
                       NEW.numero, NEW.debe, v_libros);
  END IF;
  RETURN NULL;
END $fn$;
DROP TRIGGER IF EXISTS trg_cobro_deja_su_deuda ON contabilidad.cobro_caja;
CREATE CONSTRAINT TRIGGER trg_cobro_deja_su_deuda AFTER UPDATE OF estado ON contabilidad.cobro_caja DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.estado = 'REVISADO' AND OLD.estado IS DISTINCT FROM 'REVISADO') EXECUTE FUNCTION contabilidad.fn_cobro_deja_su_deuda();
REVOKE ALL ON FUNCTION contabilidad.fn_cobro_deja_su_deuda() FROM PUBLIC;

-- ── De qué renglón salió cada deuda ──────────────────────────────────────────────────────

-- Lo que quedó debiendo en cada renglón vigente de un cobro.
CREATE OR REPLACE VIEW contabilidad.v_renglon_que_debe AS
SELECT r.id_renglon, c.id_cobro, c.numero, c.estado, c.id_estudiante, c.id_transaccion, r.orden, r.tipo, r.clase_cargo, r.concepto,
       COALESCE(r.fecha_origen, c.fecha) AS desde, r.importe AS total, COALESCE(p.debe, r.debe) AS debe, r.id_paquete_alumno
  FROM contabilidad.cobro_caja c JOIN contabilidad.cobro_caja_renglon r USING (id_cobro, version)
  LEFT JOIN contabilidad.paquete_alumno p USING (id_paquete_alumno)
 WHERE COALESCE(p.debe, r.debe) > 0;

-- La que todavía no está en los libros: su cobro, o el paquete que contabilidad vendió aparte, espera el check.
CREATE OR REPLACE VIEW contabilidad.v_deuda_por_revisar AS
SELECT id_renglon, id_cobro, numero, estado, id_estudiante, tipo, clase_cargo, concepto, desde, total, debe, id_paquete_alumno
  FROM contabilidad.v_renglon_que_debe WHERE estado IN ('POR_REVISAR', 'OBSERVADO')
UNION ALL
SELECT NULL, NULL, numero, estado, id_estudiante, 'PAQUETE', NULL, nombre, fecha_venta, precio, debe, id_paquete_alumno
  FROM contabilidad.paquete_alumno WHERE id_cobro IS NULL AND estado IN ('POR_CONFIRMAR', 'OBSERVADO') AND debe > 0;

-- La que ya está: el asiento del cobro carga una línea por renglón, en el mismo orden.
CREATE OR REPLACE VIEW contabilidad.v_deuda_de_cobro AS
SELECT x.id_transaccion, p.id_partida, p.importe, r.id_renglon, r.id_cobro, r.numero, r.tipo, r.clase_cargo, r.concepto, r.desde, r.total, r.debe
  FROM (SELECT b.id_transaccion, b.id_partida, b.importe, row_number() OVER (PARTITION BY b.id_transaccion ORDER BY b.id_movimiento) AS n
          FROM contabilidad.partida_abierta b WHERE b.entidad_tipo = 'ESTUDIANTE_CXC' AND b.importe > 0
           AND b.id_transaccion IN (SELECT c.id_transaccion FROM contabilidad.cobro_caja c WHERE c.id_transaccion IS NOT NULL)) p
  FULL JOIN (SELECT q.*, row_number() OVER (PARTITION BY q.id_transaccion ORDER BY q.orden) AS n
               FROM contabilidad.v_renglon_que_debe q WHERE q.id_transaccion IS NOT NULL) r
         ON r.id_transaccion = p.id_transaccion AND r.n = p.n
  CROSS JOIN LATERAL (SELECT COALESCE(p.id_transaccion, r.id_transaccion) AS id_transaccion) x;
COMMENT ON VIEW contabilidad.v_deuda_de_cobro IS 'Cada deuda nacida en un cobro con su renglón. Si a una le falta el otro lado, `v_incidencias_cobros` lo dice.';

-- Una deuda dice lo mismo en su cobro y en los libros. Se suma a los demás controles una sola vez.
DO $do$
DECLARE
  v_actual text := rtrim(pg_get_viewdef('contabilidad.v_incidencias_cobros'::regclass), '; ');
BEGIN
  IF v_actual LIKE '%COBRO_Y_SU_DEUDA%' THEN RETURN; END IF;
  EXECUTE format('CREATE OR REPLACE VIEW contabilidad.v_incidencias_cobros AS %s
UNION ALL
SELECT ''COBRO_Y_SU_DEUDA'', COALESCE(x.numero, (SELECT c.numero FROM contabilidad.cobro_caja c WHERE c.id_transaccion = x.id_transaccion))::text,
       format(''Dice que debe Bs %%s y en los libros son Bs %%s'', COALESCE(x.debe, 0), COALESCE(x.importe, 0))
  FROM contabilidad.v_deuda_de_cobro x WHERE x.debe IS DISTINCT FROM x.importe', v_actual);
END $do$;

-- ── Cuentas ──────────────────────────────────────────────────────────────────────────────

INSERT INTO contabilidad.configuracion_cuenta_operativa (codigo, nombre, descripcion, id_cuenta, es_obligatoria, por_confirmar)
SELECT v.codigo, v.nombre, v.descripcion, c.id_cuenta, true, true
  FROM (VALUES
    ('INGRESO_OTROS_COBROS', 'Otros cobros a alumnos', 'Lo que se cobra en caja y no es una clase, un paquete ni un producto.', '4.2.02.001'),
    ('SALDO_ANTERIOR_CXC', 'Deudas anteriores al sistema',
     'De dónde sale lo que un alumno ya debía antes del sistema. No es un ingreso: la cuenta general baja y la del alumno sube.', '1.1.02.01.001')
  ) AS v(codigo, nombre, descripcion, cuenta)
  JOIN contabilidad.cuenta c ON c.codigo = v.cuenta AND lower(COALESCE(c.estado_registro, 'activo')) = 'activo'
ON CONFLICT (codigo) DO NOTHING;

-- Otro cobro es un ingreso. Una deuda anterior nunca lo es, y su cuenta no puede ser la de una persona.
CREATE OR REPLACE FUNCTION contabilidad.fn_exigir_tipo_cuenta_de_cargos()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_codigo text;
  v_tipo text;
BEGIN
  SELECT c.codigo, g.sub_tipo INTO v_codigo, v_tipo FROM contabilidad.cuenta c JOIN contabilidad.grupo_cuenta g USING (id_grupo_cuenta)
   WHERE c.id_cuenta = NEW.id_cuenta;
  IF NEW.codigo = 'INGRESO_OTROS_COBROS' AND v_tipo <> 'INGRESO' THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_cuenta_operativa_tipo', COLUMN = 'id_cuenta',
      MESSAGE = format('La cuenta %s es de tipo %s y «%s» necesita una de tipo INGRESO.', v_codigo, v_tipo, NEW.nombre);
  ELSIF NEW.codigo = 'SALDO_ANTERIOR_CXC' AND (v_tipo NOT IN ('ACTIVO', 'PATRIMONIO')
        OR EXISTS (SELECT 1 FROM contabilidad.cuenta_asignacion a WHERE a.id_cuenta = NEW.id_cuenta
                      AND num_nonnulls(a.id_persona_estudiante, a.id_persona_tutor) > 0)) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_cuenta_operativa_tipo', COLUMN = 'id_cuenta',
      MESSAGE = format('La cuenta %s no sirve para «%s»: tiene que ser de activo o patrimonio y no estar a nombre de una persona.', v_codigo, NEW.nombre);
  END IF;
  RETURN NEW;
END $fn$;
CREATE OR REPLACE TRIGGER trg_cuenta_de_cargos_tipo BEFORE INSERT OR UPDATE OF id_cuenta, codigo ON contabilidad.configuracion_cuenta_operativa
  FOR EACH ROW WHEN (NEW.codigo IN ('INGRESO_OTROS_COBROS', 'SALDO_ANTERIOR_CXC')) EXECUTE FUNCTION contabilidad.fn_exigir_tipo_cuenta_de_cargos();
