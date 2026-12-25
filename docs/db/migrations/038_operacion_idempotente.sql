-- 038_operacion_idempotente.sql
-- Propósito:
--   Guardar el resultado de cada operación enviada con `Idempotency-Key`, para que un
--   reintento (doble clic, corte de red) devuelva el mismo resultado en vez de repetir
--   el cobro o el asiento.
--
-- La fila se inserta en la MISMA transacción que el documento. Por eso:
--   * si la operación falla, no queda rastro y la clave se puede volver a usar;
--   * si llegan dos envíos a la vez, el segundo espera en el índice único y después lee
--     el resultado del primero.

BEGIN;

CREATE TABLE IF NOT EXISTS infraestructura.operacion_idempotente (
  id_usuario     bigint       NOT NULL,
  clave          varchar(200) NOT NULL,
  operacion      varchar(120) NOT NULL,
  huella         char(64)     NOT NULL,
  respuesta      json,
  fecha_registro timestamptz  NOT NULL DEFAULT now(),
  expira_en      timestamptz  NOT NULL DEFAULT now() + interval '30 days',
  CONSTRAINT operacion_idempotente_pkey PRIMARY KEY (id_usuario, clave),
  CONSTRAINT ck_operacion_idempotente_clave CHECK (length(clave) BETWEEN 8 AND 200)
);

CREATE INDEX IF NOT EXISTS ix_operacion_idempotente_expira
  ON infraestructura.operacion_idempotente (expira_en);

COMMENT ON TABLE infraestructura.operacion_idempotente IS
  'Resultado de operaciones enviadas con Idempotency-Key. id_usuario 0 = sin sesión (solo desarrollo).';
COMMENT ON COLUMN infraestructura.operacion_idempotente.huella IS
  'SHA-256 de la operación y su contenido: detecta la misma clave con datos distintos.';

COMMIT;
