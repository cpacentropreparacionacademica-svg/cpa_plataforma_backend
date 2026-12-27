-- 115_seguimiento_de_cobranza.sql
-- Propósito:
--   Lo que se habló con cada alumno que debe: a quién se llamó, qué respondió, qué prometió y cuándo
--   volver a llamarlo. Y el aviso del día en que vence una promesa que no se pagó.
--
-- Reglas:
--   * Es un historial: se agrega, no se edita ni se borra. No genera asientos.
--   * De cada alumno vale su última promesa. Se cumple sola cuando lo que pagó de su deuda después de prometer
--     alcanza lo prometido, con check o sin él; si ese pago se anula, deja de estar cumplida.
--   * Un solo aviso por promesa y persona, aunque haya dos servidores: lo impide la clave de `aviso_promesa`.
--     Va en su propia tabla para que un servidor con la versión anterior no lo retire creyéndolo de una clase.
--
-- Datos: solo agrega. Idempotente.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.aviso', 'persona.persona_estudiante'], 'ACCESS EXCLUSIVE');

CREATE TABLE IF NOT EXISTS contabilidad.gestion_cobranza (
  id_gestion         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_estudiante      bigint NOT NULL REFERENCES persona.persona_estudiante (id_persona),
  fecha              date NOT NULL,
  medio              varchar(12) NOT NULL CHECK (medio IN ('LLAMADA', 'WHATSAPP', 'EN_PERSONA', 'OTRO')),
  resultado          varchar(12) NOT NULL CHECK (resultado IN ('PROMETIO', 'NO_CONTESTA', 'NO_PUEDE', 'RECLAMA', 'OTRO')),
  promesa_fecha      date,
  promesa_importe    numeric(12,2) CHECK (promesa_importe > 0),
  volver_el          date,
  nota               varchar(300),
  fecha_registro     timestamptz NOT NULL DEFAULT now(),
  id_usuario_creador bigint NOT NULL REFERENCES persona.persona (id_persona),
  CONSTRAINT ck_gestion_promesa CHECK (num_nonnulls(promesa_fecha, promesa_importe) = CASE resultado WHEN 'PROMETIO' THEN 2 ELSE 0 END
    AND promesa_fecha >= fecha),
  CONSTRAINT ck_gestion_volver CHECK (volver_el >= fecha),
  CONSTRAINT ck_gestion_separacion CHECK (id_usuario_creador <> id_estudiante)
);
COMMENT ON TABLE contabilidad.gestion_cobranza IS 'Seguimiento de lo que debe cada alumno. Solo se agrega.';
COMMENT ON COLUMN contabilidad.gestion_cobranza.promesa_importe IS 'Si no dijo cuánto, todo lo que debía en ese momento.';
CREATE INDEX IF NOT EXISTS ix_gestion_cobranza_estudiante ON contabilidad.gestion_cobranza (id_estudiante, id_gestion DESC);
CREATE INDEX IF NOT EXISTS ix_gestion_cobranza_promesa ON contabilidad.gestion_cobranza (promesa_fecha) WHERE promesa_fecha IS NOT NULL;

CREATE OR REPLACE TRIGGER trg_historial_inmutable BEFORE UPDATE OR DELETE ON contabilidad.gestion_cobranza
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_historial_inmutable();
CREATE OR REPLACE TRIGGER trg_impedir_vaciado BEFORE TRUNCATE ON contabilidad.gestion_cobranza
  FOR EACH STATEMENT EXECUTE FUNCTION contabilidad.fn_impedir_vaciado_con_filas();
SELECT seguridad.fn_auditar_tabla('contabilidad.gestion_cobranza');

-- Lo que un alumno debe: lo que está en los libros sin lo ya cobrado, más lo que espera el check.
CREATE OR REPLACE FUNCTION contabilidad.fn_debe_alumno(p_estudiante bigint)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT COALESCE((SELECT SUM(GREATEST(p.saldo - contabilidad.fn_apartado_partida(p.id_partida), 0)) FROM contabilidad.partida_abierta p
                    WHERE p.entidad_tipo = 'ESTUDIANTE_CXC' AND p.id_estudiante = p_estudiante AND p.saldo > 0), 0)
       + COALESCE((SELECT SUM(d.debe) FROM contabilidad.v_deuda_por_revisar d WHERE d.id_estudiante = p_estudiante), 0)
$fn$;

-- Lo que pagó de su deuda después de cada gestión. Una rebaja, un castigo, un anticipo o una compra no son pagar lo que debía.
-- El día manda; el mismo día, lo que se registró después.
CREATE OR REPLACE FUNCTION contabilidad.fn_pagado_desde_gestion(p_gestion bigint)
RETURNS numeric LANGUAGE sql STABLE SET search_path = pg_catalog AS $fn$
  SELECT COALESCE(SUM(x.importe), 0)
    FROM contabilidad.gestion_cobranza g
    JOIN LATERAL (
      SELECT c.fecha, c.fecha_registro, r.importe FROM contabilidad.cobro_caja c JOIN contabilidad.cobro_caja_renglon r USING (id_cobro, version)
       WHERE c.id_estudiante = g.id_estudiante AND c.estado <> 'ANULADO' AND r.tipo = 'DEUDA'
      UNION ALL
      SELECT r.fecha, r.fecha_registro, r.efectivo + r.qr + r.saldo_a_favor - r.queda_a_favor FROM contabilidad.recibo_cobro r
       WHERE r.id_estudiante = g.id_estudiante AND NOT EXISTS (SELECT 1 FROM contabilidad.transaccion t WHERE t.id_transaccion_revertida = r.id_transaccion)) x
      ON x.fecha > g.fecha OR (x.fecha = g.fecha AND x.fecha_registro > g.fecha_registro)
   WHERE g.id_gestion = p_gestion
$fn$;

-- La promesa que vale de cada alumno. Si ya no debe nada y pagó algo, está cumplida aunque le hayan rebajado el resto.
CREATE OR REPLACE VIEW contabilidad.v_promesa_de_pago AS
SELECT u.id_gestion, u.id_estudiante, u.promesa_fecha AS fecha, u.promesa_importe AS importe, k.pagado, d.debe,
       k.pagado >= u.promesa_importe OR (k.pagado > 0 AND d.debe = 0) AS cumplida
  FROM (SELECT DISTINCT ON (g.id_estudiante) g.* FROM contabilidad.gestion_cobranza g
         WHERE g.promesa_fecha IS NOT NULL ORDER BY g.id_estudiante, g.id_gestion DESC) u
  CROSS JOIN LATERAL (SELECT contabilidad.fn_pagado_desde_gestion(u.id_gestion) AS pagado) k
  CROSS JOIN LATERAL (SELECT contabilidad.fn_debe_alumno(u.id_estudiante) AS debe) d;

-- ── El aviso ─────────────────────────────────────────────────────────────────────────────

-- Con todos los de antes, también los de la 113: esta lista reemplaza a la suya.
ALTER TABLE servicios_educativos.aviso DROP CONSTRAINT IF EXISTS aviso_tipo_check;
ALTER TABLE servicios_educativos.aviso ADD CONSTRAINT aviso_tipo_check CHECK (tipo = ANY (ARRAY['CLASE_PRONTO', 'CLASE_EMPIEZA',
  'CLASE_NO_INICIO', 'FALTA_ASISTENCIA', 'FALTA_CERRAR', 'CURSO_TERMINA', 'CLASE_ASIGNADA', 'CLASE_QUITADA',
  'PROMESA_VENCE', 'PRUEBA']::text[]));

CREATE TABLE IF NOT EXISTS servicios_educativos.aviso_promesa (
  id_persona bigint NOT NULL,
  id_gestion bigint NOT NULL REFERENCES contabilidad.gestion_cobranza (id_gestion),
  id_aviso   bigint NOT NULL UNIQUE REFERENCES servicios_educativos.aviso (id_aviso) ON DELETE CASCADE,
  PRIMARY KEY (id_persona, id_gestion)
);
COMMENT ON TABLE servicios_educativos.aviso_promesa IS 'De qué promesa habla cada aviso. Su clave impide avisar dos veces lo mismo a la misma persona.';
CREATE INDEX IF NOT EXISTS ix_aviso_promesa_gestion ON servicios_educativos.aviso_promesa (id_gestion);
