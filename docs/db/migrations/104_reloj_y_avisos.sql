-- 104_reloj_y_avisos.sql
-- Propósito:
--   Que una clase empiece sola a su hora y que el tutor y coordinación reciban un aviso.
--
--   * `cita.iniciada_sola` y `clase_curso.iniciada_en`: la inició el reloj de la API. No se anota a
--     ninguna persona: el historial dice que fue automático.
--   * `aviso` es la bandeja de cada persona. `aviso_clase` dice de qué clases habla cada aviso y a
--     qué hora: su clave impide avisar dos veces lo mismo, aunque haya dos servidores. Si la clase
--     se mueve cambia la hora, así que vuelve a avisarse y el aviso anterior se retira.
--   * `aviso_dispositivo`: a dónde se envía. Es de la última persona que lo registró y se borra al
--     cerrar su sesión, al cambiar la clave o al desactivar la cuenta, venga de donde venga.
--   * `aviso_envio`: la cola, con reintentos. El envío ocurre fuera de toda transacción.
--
-- Convive con la versión anterior de la API: las columnas nuevas tienen valor por defecto, y una cita
-- iniciada sola se cierra igual que las demás. No depende de la 103.
-- Datos: no modifica filas. Idempotente.

-- Todos los bloqueos juntos y antes de empezar. La sesión va antes que la persona, como al ingresar.
SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['servicios_educativos.cita', 'servicios_educativos.clase_curso',
  'seguridad.sesion', 'persona.persona'], 'ACCESS EXCLUSIVE');

ALTER TABLE servicios_educativos.cita
  ADD COLUMN IF NOT EXISTS iniciada_sola boolean NOT NULL DEFAULT false,
  DROP CONSTRAINT IF EXISTS ck_cita_iniciada_sola;
ALTER TABLE servicios_educativos.cita
  ADD CONSTRAINT ck_cita_iniciada_sola CHECK (NOT iniciada_sola OR num_nonnulls(iniciada_por, iniciada_motivo) = 0);
COMMENT ON COLUMN servicios_educativos.cita.iniciada_sola IS
  'La inició el reloj a su hora programada, no una persona. Si nadie vino, se puede marcar aunque esté en curso.';

ALTER TABLE servicios_educativos.clase_curso ADD COLUMN IF NOT EXISTS iniciada_en timestamp;
COMMENT ON COLUMN servicios_educativos.clase_curso.iniciada_en IS
  'Cuándo la pasó el reloj a «En curso». No dice que se haya dictado: eso sale de la asistencia.';

-- La de la 061, más el inicio automático: sin esto el historial lo atribuiría a quien creó la cita.
CREATE OR REPLACE FUNCTION servicios_educativos.fn_cita_evento()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE
  v_anterior text := CASE WHEN TG_OP = 'UPDATE' THEN OLD.estado END;
  v_tipo text := CASE
    WHEN TG_OP = 'INSERT' THEN 'CREADA'
    WHEN NEW.estado_registro = 'Inactivo' OR (OLD.estado IN ('CANCELADA', 'REPROGRAMADA') AND NEW.estado = 'PROGRAMADA') THEN 'DESHECHA'
    WHEN NEW.estado <> OLD.estado THEN NEW.estado
    ELSE 'EDITADA' END;
  v_en_lugar text := CASE NEW.estado WHEN 'EN_CURSO' THEN NEW.iniciada_motivo
                                     WHEN 'POR_CONFIRMAR' THEN NEW.cerrada_motivo
                                     WHEN 'NO_ASISTIO' THEN NEW.cerrada_motivo END;
  v_sola boolean := v_tipo = 'EN_CURSO' AND NEW.iniciada_sola;
BEGIN
  INSERT INTO servicios_educativos.cita_evento
    (id_cita, tipo, estado_anterior, estado, id_tutor_anterior, version, id_usuario, motivo, en_lugar_del_tutor, datos)
  SELECT NEW.id_cita, v_tipo, v_anterior, NEW.estado,
         CASE WHEN TG_OP = 'UPDATE' AND OLD.id_tutor <> NEW.id_tutor THEN OLD.id_tutor END,
         NEW.version_registro,
         CASE WHEN NOT v_sola THEN COALESCE(NEW.id_usuario_modificacion, NEW.id_usuario_creador) END,
         CASE v_tipo WHEN 'CREADA' THEN COALESCE(NEW.atraso_motivo, NEW.reprogramacion_motivo)
                     WHEN 'CANCELADA' THEN concat_ws(': ', NEW.cancelacion_motivo, NEW.cancelacion_detalle)
                     WHEN 'REPROGRAMADA' THEN NEW.reprogramacion_motivo
                     WHEN 'OBSERVADA' THEN NEW.observacion
                     WHEN 'EDITADA' THEN CASE WHEN NEW.atraso_registrado IS DISTINCT FROM OLD.atraso_registrado THEN NEW.atraso_motivo END
                     WHEN 'DESHECHA' THEN NULL
                     ELSE v_en_lugar END,
         v_tipo IN ('EN_CURSO', 'POR_CONFIRMAR', 'NO_ASISTIO') AND v_en_lugar IS NOT NULL,
         jsonb_build_object('inicio', to_char(NEW.inicio, 'YYYY-MM-DD"T"HH24:MI:SS'),
                            'fin', to_char(NEW.fin, 'YYYY-MM-DD"T"HH24:MI:SS'),
                            'id_tutor', NEW.id_tutor::text, 'id_aula', NEW.id_aula::text,
                            'id_materia', NEW.id_materia_tree::text, 'motivo', NEW.motivo,
                            'alumnos', (SELECT COALESCE(jsonb_agg(e.id_estudiante::text ORDER BY e.id_estudiante), '[]')
                                          FROM servicios_educativos.cita_estudiante e
                                         WHERE e.id_cita = NEW.id_cita AND e.estado <> 'RETIRADO'))
         || CASE WHEN v_tipo = 'POR_CONFIRMAR' AND NEW.fin_anotado IS NOT NULL THEN jsonb_build_object('correccion_fin',
              jsonb_build_object('hora_anotada', to_char(NEW.fin_anotado, 'YYYY-MM-DD"T"HH24:MI:SS'),
                                 'motivo', NEW.fin_correccion_motivo)) ELSE '{}' END
         || CASE WHEN v_sola THEN '{"iniciada_sola": true}'::jsonb ELSE '{}' END;
  RETURN NULL;
END $fn$;

-- ── Bandeja ──────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS servicios_educativos.aviso (
  id_aviso   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_persona bigint NOT NULL REFERENCES persona.persona (id_persona) ON DELETE CASCADE,
  tipo       varchar(20) NOT NULL CHECK (tipo = ANY (ARRAY['CLASE_PRONTO', 'CLASE_EMPIEZA', 'CLASE_NO_INICIO',
    'FALTA_ASISTENCIA', 'FALTA_CERRAR', 'CURSO_TERMINA', 'PRUEBA']::text[])),
  titulo     varchar(120) NOT NULL,
  texto      varchar(400) NOT NULL,
  enlace     varchar(200) NOT NULL CHECK (enlace ~ '^/([^/\\]|$)'),
  creado     timestamptz NOT NULL,
  vence      timestamptz NOT NULL,
  leido      timestamptz,
  retirado   timestamptz
);
COMMENT ON TABLE servicios_educativos.aviso IS 'Bandeja de avisos de cada persona. Sin nombres de alumnos ni importes.';
COMMENT ON COLUMN servicios_educativos.aviso.vence IS 'Después de este momento ya no se envía al dispositivo; en la bandeja sigue.';
COMMENT ON COLUMN servicios_educativos.aviso.retirado IS 'La clase se movió, se canceló o lo pendiente ya se hizo: deja de verse.';
CREATE INDEX IF NOT EXISTS ix_aviso_persona ON servicios_educativos.aviso (id_persona, id_aviso DESC) WHERE retirado IS NULL;
CREATE INDEX IF NOT EXISTS ix_aviso_creado ON servicios_educativos.aviso (creado);

CREATE TABLE IF NOT EXISTS servicios_educativos.aviso_clase (
  id_persona bigint NOT NULL,
  tipo       varchar(20) NOT NULL,
  origen     varchar(10) NOT NULL CHECK (origen = ANY (ARRAY['CITA', 'SESION', 'CURSO']::text[])),
  id_origen  bigint NOT NULL,
  hora       timestamp NOT NULL,
  id_aviso   bigint NOT NULL REFERENCES servicios_educativos.aviso (id_aviso) ON DELETE CASCADE,
  como_tutor boolean NOT NULL,
  PRIMARY KEY (id_persona, tipo, origen, id_origen, hora)
);
COMMENT ON TABLE servicios_educativos.aviso_clase IS
  'De qué habla cada aviso: una cita, una sesión de curso o un curso, y a qué hora. Su clave impide repetirlo.';
CREATE INDEX IF NOT EXISTS ix_aviso_clase_aviso ON servicios_educativos.aviso_clase (id_aviso);

CREATE TABLE IF NOT EXISTS servicios_educativos.aviso_preferencia (
  id_persona    bigint PRIMARY KEY REFERENCES persona.persona (id_persona) ON DELETE CASCADE,
  clase_pronto  boolean NOT NULL DEFAULT true,
  minutos_antes smallint NOT NULL DEFAULT 15 CHECK (minutos_antes IN (5, 10, 15, 30, 60)),
  clase_empieza boolean NOT NULL DEFAULT true,
  pendientes    boolean NOT NULL DEFAULT true,
  curso_termina boolean NOT NULL DEFAULT true
);
COMMENT ON TABLE servicios_educativos.aviso_preferencia IS 'Qué avisos quiere cada persona. Sin fila valen los valores por defecto.';

-- ── Dispositivos y envíos ────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS servicios_educativos.aviso_dispositivo (
  id_dispositivo bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_persona     bigint NOT NULL REFERENCES persona.persona (id_persona) ON DELETE CASCADE,
  canal          varchar(3) NOT NULL CHECK (canal = ANY (ARRAY['WEB', 'IOS']::text[])),
  direccion      varchar(1000) NOT NULL UNIQUE,
  p256dh         varchar(100),
  auth           varchar(40),
  nombre         varchar(80),
  id_sesion      bigint NOT NULL,
  huella_equipo  text,
  registrado     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_aviso_dispositivo_claves CHECK (num_nonnulls(p256dh, auth) = CASE canal WHEN 'WEB' THEN 2 ELSE 0 END)
);
COMMENT ON TABLE servicios_educativos.aviso_dispositivo IS
  'A dónde se envían los avisos: el navegador (endpoint) o el iPhone (token) de la última persona que lo registró.';
CREATE INDEX IF NOT EXISTS ix_aviso_dispositivo_persona ON servicios_educativos.aviso_dispositivo (id_persona);

CREATE TABLE IF NOT EXISTS servicios_educativos.aviso_envio (
  id_envio       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_aviso       bigint NOT NULL REFERENCES servicios_educativos.aviso (id_aviso) ON DELETE CASCADE,
  id_dispositivo bigint NOT NULL REFERENCES servicios_educativos.aviso_dispositivo (id_dispositivo) ON DELETE CASCADE,
  estado         varchar(10) NOT NULL DEFAULT 'PENDIENTE' CHECK (estado = ANY (ARRAY['PENDIENTE', 'ENVIADO', 'FALLIDO', 'VENCIDO']::text[])),
  intentos       smallint NOT NULL DEFAULT 0,
  proximo        timestamptz NOT NULL,
  respuesta      smallint,
  UNIQUE (id_aviso, id_dispositivo)
);
COMMENT ON COLUMN servicios_educativos.aviso_envio.proximo IS
  'Desde cuándo se puede intentar. Al tomarlo se adelanta: si el servidor cae a medio envío, otro lo retoma.';
COMMENT ON COLUMN servicios_educativos.aviso_envio.respuesta IS 'Código HTTP del servicio de avisos; 0 si no respondió.';
CREATE INDEX IF NOT EXISTS ix_aviso_envio_pendiente ON servicios_educativos.aviso_envio (proximo) WHERE estado = 'PENDIENTE';
CREATE INDEX IF NOT EXISTS ix_aviso_envio_dispositivo ON servicios_educativos.aviso_envio (id_dispositivo);

-- Salir, cambiar la clave o desactivar la cuenta cierran la sesión (029): por aquí pasan las tres.
CREATE OR REPLACE FUNCTION seguridad.fn_quitar_dispositivos_de_sesion()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
BEGIN
  -- También el que se registró en una sesión anterior del mismo equipo, ya vencida. Quien cambia su
  -- propia clave conserva el dispositivo de la sesión que sigue abierta.
  DELETE FROM servicios_educativos.aviso_dispositivo d
   WHERE d.id_persona = NEW.id_persona
     AND (d.id_sesion = NEW.id_sesion OR d.huella_equipo = NEW.metadata->>'deviceTokenHash')
     AND d.id_sesion::text <> COALESCE(current_setting('cpa.conservar_sesion', true), '');
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER trg_quitar_dispositivos AFTER UPDATE OF esta_activa ON seguridad.sesion
  FOR EACH ROW WHEN (OLD.esta_activa AND NOT NEW.esta_activa) EXECUTE FUNCTION seguridad.fn_quitar_dispositivos_de_sesion();

-- El endpoint y sus claves permiten escribirle a ese equipo: no se copian en la auditoría.
SELECT seguridad.fn_auditar_tabla('servicios_educativos.aviso_dispositivo', ARRAY['direccion', 'p256dh', 'auth', 'huella_equipo']);
SELECT seguridad.fn_auditar_tabla('servicios_educativos.aviso_preferencia');
REVOKE ALL ON servicios_educativos.aviso_dispositivo FROM PUBLIC;
REVOKE ALL ON FUNCTION seguridad.fn_quitar_dispositivos_de_sesion() FROM PUBLIC;
