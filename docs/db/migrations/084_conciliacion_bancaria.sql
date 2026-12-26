-- 084_conciliacion_bancaria.sql
-- Propósito:
--   Comparar el extracto del banco con las cuentas de banco y QR del libro.
--
-- Cómo funciona:
--   * Una cuenta bancaria (la real) reúne una o varias cuentas contables: lo cobrado por QR se asienta
--     en su propia cuenta, pero llega al mismo banco. Una cuenta contable es de un solo banco.
--   * Del extracto se guardan los movimientos y sus saldos. Ni el archivo ni las demás columnas.
--   * Un emparejamiento (`conciliacion_grupo`) une movimientos del banco con movimientos del libro que
--     suman lo mismo. No crea asientos ni cambia los que hay. Se deshace dejando rastro.
--   * Lo que no está emparejado es una partida en tránsito, y el resumen de un mes la explica.
--   * `conciliacion_cierre` es el documento de un mes conciliado. Se reabre, no se borra.
--   * El efectivo no pasa por aquí: tiene su cierre de caja (055).
--
-- Las reglas que no pueden fallar están en la 085. No modifica datos existentes. Idempotente.

-- Todas de una vez, como la 080: así no se traba con una operación a medias.
SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['persona.persona', 'contabilidad.cuenta',
  'contabilidad.transaccion_movimiento_cuenta'], 'SHARE ROW EXCLUSIVE');

CREATE TABLE IF NOT EXISTS contabilidad.cuenta_bancaria (
  id_cuenta_bancaria bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  nombre        varchar(80) NOT NULL CHECK (length(btrim(nombre)) >= 3),
  terminacion   varchar(4) CHECK (terminacion ~ '^[0-9]{2,4}$'),
  desde         date,
  saldo_inicial numeric(18,2),
  formato       jsonb,
  dias_aviso    smallint NOT NULL DEFAULT 3 CHECK (dias_aviso BETWEEN 1 AND 30),
  dias_ventana  smallint NOT NULL DEFAULT 7 CHECK (dias_ventana BETWEEN 1 AND 31),
  activa        boolean NOT NULL DEFAULT true,
  version_fila  integer NOT NULL DEFAULT 1,
  creado_por    bigint,
  creado_en     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_cuenta_bancaria_inicio CHECK (num_nulls(desde, saldo_inicial) IN (0, 2))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_cuenta_bancaria_nombre ON contabilidad.cuenta_bancaria (lower(btrim(nombre)));
COMMENT ON TABLE contabilidad.cuenta_bancaria IS 'Cuenta real del banco. Nunca guarda el número completo: solo cómo termina.';
COMMENT ON COLUMN contabilidad.cuenta_bancaria.desde IS 'Primer día con extracto. Lo anterior del libro se da por conciliado, salvo lo que se marque.';
COMMENT ON COLUMN contabilidad.cuenta_bancaria.formato IS 'Qué columna del extracto es cada cosa, confirmado por una persona.';
COMMENT ON COLUMN contabilidad.cuenta_bancaria.dias_aviso IS 'Días que se espera un QR antes de avisar que no llegó.';
COMMENT ON COLUMN contabilidad.cuenta_bancaria.dias_ventana IS 'Días de diferencia que se toleran entre el banco y el libro al proponer.';

CREATE TABLE IF NOT EXISTS contabilidad.cuenta_bancaria_libro (
  id_cuenta          bigint PRIMARY KEY REFERENCES contabilidad.cuenta (id_cuenta),
  id_cuenta_bancaria bigint NOT NULL REFERENCES contabilidad.cuenta_bancaria (id_cuenta_bancaria),
  principal          boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_cuenta_bancaria_principal ON contabilidad.cuenta_bancaria_libro (id_cuenta_bancaria) WHERE principal;
COMMENT ON COLUMN contabilidad.cuenta_bancaria_libro.principal IS 'La que usan los asientos que nacen del extracto: comisiones, ITF, intereses.';

CREATE TABLE IF NOT EXISTS contabilidad.conciliacion_partida_inicial (
  id_movimiento      bigint PRIMARY KEY REFERENCES contabilidad.transaccion_movimiento_cuenta (id_movimiento),
  id_cuenta_bancaria bigint NOT NULL REFERENCES contabilidad.cuenta_bancaria (id_cuenta_bancaria),
  trato              varchar(15) NOT NULL CHECK (trato IN ('EN_TRANSITO', 'AJUSTE_INICIAL'))
);
COMMENT ON TABLE contabilidad.conciliacion_partida_inicial IS
  'Al empezar: movimientos anteriores que el banco todavía no reflejaba, y asientos posteriores que corrigen el saldo de partida.';

CREATE TABLE IF NOT EXISTS contabilidad.extracto_bancario (
  id_extracto        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero             varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^EX-[0-9]{4}-[0-9]{4,}$'),
  id_cuenta_bancaria bigint NOT NULL REFERENCES contabilidad.cuenta_bancaria (id_cuenta_bancaria),
  desde              date NOT NULL,
  hasta              date NOT NULL,
  saldo_inicial      numeric(18,2),
  saldo_final        numeric(18,2),
  huella_archivo     varchar(64) NOT NULL,
  nuevas             integer NOT NULL CHECK (nuevas >= 0),
  repetidas          integer NOT NULL CHECK (repetidas >= 0),
  descartadas        integer NOT NULL DEFAULT 0 CHECK (descartadas >= 0),
  estado             varchar(10) NOT NULL DEFAULT 'VIGENTE' CHECK (estado IN ('VIGENTE', 'ANULADO')),
  subido_por         bigint NOT NULL REFERENCES persona.persona (id_persona),
  subido_en          timestamptz NOT NULL DEFAULT now(),
  anulado_por        bigint REFERENCES persona.persona (id_persona),
  anulado_en         timestamptz,
  motivo_anulacion   text,
  CONSTRAINT ck_extracto_fechas CHECK (hasta >= desde AND desde >= DATE '2000-01-01'),
  CONSTRAINT ck_extracto_anulado CHECK (CASE WHEN estado = 'VIGENTE'
    THEN num_nonnulls(anulado_por, anulado_en, motivo_anulacion) = 0
    ELSE num_nulls(anulado_por, anulado_en) = 0 AND length(btrim(COALESCE(motivo_anulacion, ''))) >= 3 END)
);
CREATE INDEX IF NOT EXISTS ix_extracto_cuenta ON contabilidad.extracto_bancario (id_cuenta_bancaria, desde, hasta) WHERE estado = 'VIGENTE';
COMMENT ON COLUMN contabilidad.extracto_bancario.descartadas IS 'Filas con error o repetidas que una persona decidió no guardar.';

CREATE TABLE IF NOT EXISTS contabilidad.movimiento_banco (
  id_movimiento_banco bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_extracto         bigint NOT NULL REFERENCES contabilidad.extracto_bancario (id_extracto),
  id_cuenta_bancaria  bigint NOT NULL REFERENCES contabilidad.cuenta_bancaria (id_cuenta_bancaria),
  fecha               date NOT NULL,
  importe             numeric(18,2) NOT NULL CHECK (importe <> 0),
  referencia          varchar(80),
  detalle             varchar(300),
  saldo               numeric(18,2),
  huella              varchar(64) NOT NULL,
  ocurrencia          smallint NOT NULL CHECK (ocurrencia > 0),
  vigente             boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_movimiento_banco ON contabilidad.movimiento_banco (id_cuenta_bancaria, huella, ocurrencia) WHERE vigente;
CREATE INDEX IF NOT EXISTS ix_movimiento_banco_fecha ON contabilidad.movimiento_banco (id_cuenta_bancaria, fecha, id_movimiento_banco) WHERE vigente;
CREATE INDEX IF NOT EXISTS ix_movimiento_banco_extracto ON contabilidad.movimiento_banco (id_extracto);
COMMENT ON COLUMN contabilidad.movimiento_banco.importe IS 'Positivo: entró dinero al banco. Negativo: salió.';
COMMENT ON COLUMN contabilidad.movimiento_banco.ocurrencia IS 'Dos pagos iguales del mismo día son el 1 y el 2: no se confunden con una fila repetida.';

CREATE TABLE IF NOT EXISTS contabilidad.conciliacion_grupo (
  id_grupo           bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  id_cuenta_bancaria bigint NOT NULL REFERENCES contabilidad.cuenta_bancaria (id_cuenta_bancaria),
  hasta              date NOT NULL,
  origen             varchar(10) NOT NULL CHECK (origen IN ('SEGURO', 'PROBABLE', 'MANUAL', 'ASIENTO')),
  puntaje            smallint CHECK (puntaje BETWEEN 0 AND 100),
  razones            jsonb NOT NULL DEFAULT '[]',
  vigente            boolean NOT NULL DEFAULT true,
  confirmado_por     bigint NOT NULL REFERENCES persona.persona (id_persona),
  confirmado_en      timestamptz NOT NULL DEFAULT now(),
  deshecho_por       bigint REFERENCES persona.persona (id_persona),
  deshecho_en        timestamptz,
  motivo             text,
  CONSTRAINT ck_grupo_deshecho CHECK (CASE WHEN vigente THEN num_nonnulls(deshecho_por, deshecho_en, motivo) = 0
    ELSE num_nulls(deshecho_por, deshecho_en) = 0 AND length(btrim(COALESCE(motivo, ''))) >= 3 END)
);
CREATE INDEX IF NOT EXISTS ix_conciliacion_grupo ON contabilidad.conciliacion_grupo (id_cuenta_bancaria, id_grupo DESC);
COMMENT ON TABLE contabilidad.conciliacion_grupo IS 'Movimientos del banco y del libro que son el mismo dinero.';
COMMENT ON COLUMN contabilidad.conciliacion_grupo.hasta IS 'Fecha del último movimiento del grupo: antes de ese día sigue en tránsito.';

CREATE TABLE IF NOT EXISTS contabilidad.conciliacion_item (
  id_item             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id_grupo            bigint NOT NULL REFERENCES contabilidad.conciliacion_grupo (id_grupo),
  id_movimiento_banco bigint REFERENCES contabilidad.movimiento_banco (id_movimiento_banco),
  id_movimiento       bigint REFERENCES contabilidad.transaccion_movimiento_cuenta (id_movimiento),
  vigente             boolean NOT NULL DEFAULT true,
  CONSTRAINT ck_conciliacion_item_lado CHECK (num_nonnulls(id_movimiento_banco, id_movimiento) = 1)
);
CREATE INDEX IF NOT EXISTS ix_conciliacion_item_grupo ON contabilidad.conciliacion_item (id_grupo);
CREATE UNIQUE INDEX IF NOT EXISTS ux_conciliado_banco ON contabilidad.conciliacion_item (id_movimiento_banco) WHERE vigente;
CREATE UNIQUE INDEX IF NOT EXISTS ux_conciliado_libro ON contabilidad.conciliacion_item (id_movimiento) WHERE vigente;

CREATE TABLE IF NOT EXISTS contabilidad.conciliacion_regla (
  id_regla     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tipo         varchar(10) NOT NULL CHECK (tipo IN ('PAGADOR', 'CONCEPTO')),
  patron       varchar(120) NOT NULL CHECK (patron ~ '^[a-z0-9ñ]+( [a-z0-9ñ]+)*$'),
  id_persona   bigint REFERENCES persona.persona (id_persona),
  clase        varchar(10) CHECK (clase IN ('COMISION', 'ITF', 'TRASPASO', 'INTERES', 'OTRO')),
  id_cuenta    bigint REFERENCES contabilidad.cuenta (id_cuenta),
  veces        integer NOT NULL DEFAULT 1 CHECK (veces >= 0),
  origen       varchar(10) NOT NULL DEFAULT 'APRENDIDA' CHECK (origen IN ('APRENDIDA', 'EDITADA')),
  activa       boolean NOT NULL DEFAULT true,
  creado_por   bigint,
  creado_en    timestamptz NOT NULL DEFAULT now(),
  usado_en     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_regla_segun_tipo CHECK (CASE tipo WHEN 'PAGADOR' THEN id_persona IS NOT NULL AND num_nonnulls(clase, id_cuenta) = 0
    ELSE id_persona IS NULL AND num_nulls(clase, id_cuenta) = 0 END)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_conciliacion_regla ON contabilidad.conciliacion_regla (tipo, patron, COALESCE(id_persona, 0)) WHERE activa;
COMMENT ON TABLE contabilidad.conciliacion_regla IS
  'Lo aprendido de lo que confirma el contador: quién paga por quién y qué cuenta lleva cada cargo. Solo propone.';

CREATE TABLE IF NOT EXISTS contabilidad.conciliacion_aviso_visto (
  id_cuenta_bancaria bigint NOT NULL REFERENCES contabilidad.cuenta_bancaria (id_cuenta_bancaria),
  clave              varchar(120) NOT NULL,
  nota               varchar(300) NOT NULL CHECK (length(btrim(nota)) >= 3),
  por                bigint NOT NULL REFERENCES persona.persona (id_persona),
  en                 timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id_cuenta_bancaria, clave)
);
COMMENT ON TABLE contabilidad.conciliacion_aviso_visto IS 'Avisos que alguien ya revisó, y qué encontró.';

CREATE TABLE IF NOT EXISTS contabilidad.conciliacion_cierre (
  id_cierre          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  numero             varchar(20) NOT NULL UNIQUE CHECK (numero ~ '^CB-[0-9]{4}-[0-9]{4,}$'),
  id_cuenta_bancaria bigint NOT NULL REFERENCES contabilidad.cuenta_bancaria (id_cuenta_bancaria),
  mes                date NOT NULL CHECK (EXTRACT(day FROM mes) = 1),
  hasta              date NOT NULL GENERATED ALWAYS AS ((mes + interval '1 month' - interval '1 day')::date) STORED,
  estado             varchar(10) NOT NULL DEFAULT 'CERRADA' CHECK (estado IN ('CERRADA', 'REABIERTA')),
  saldo_banco        numeric(18,2) NOT NULL,
  en_transito        numeric(18,2) NOT NULL,
  sin_registrar      numeric(18,2) NOT NULL,
  saldo_libro        numeric(18,2) NOT NULL,
  saldo_escrito      boolean NOT NULL DEFAULT false,
  partidas           jsonb NOT NULL DEFAULT '[]',
  motivo_pendientes  text,
  cerrado_por        bigint NOT NULL REFERENCES persona.persona (id_persona),
  cerrado_en         timestamptz NOT NULL DEFAULT now(),
  reabierto_por      bigint REFERENCES persona.persona (id_persona),
  reabierto_en       timestamptz,
  motivo_reapertura  text,
  CONSTRAINT ck_conciliacion_cuadra CHECK (saldo_banco + en_transito - sin_registrar = saldo_libro),
  CONSTRAINT ck_conciliacion_reapertura CHECK (CASE WHEN estado = 'CERRADA'
    THEN num_nonnulls(reabierto_por, reabierto_en, motivo_reapertura) = 0
    ELSE num_nulls(reabierto_por, reabierto_en) = 0 AND length(btrim(COALESCE(motivo_reapertura, ''))) >= 3 END),
  CONSTRAINT ck_reabre_otra_persona CHECK (reabierto_por <> cerrado_por)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_conciliacion_cierre ON contabilidad.conciliacion_cierre (id_cuenta_bancaria, mes) WHERE estado = 'CERRADA';
COMMENT ON TABLE contabilidad.conciliacion_cierre IS 'Mes conciliado: saldo del banco, más lo que está en tránsito, menos lo que falta registrar, igual al libro.';
COMMENT ON COLUMN contabilidad.conciliacion_cierre.saldo_escrito IS 'El extracto no traía saldo y lo escribió quien cerró.';
COMMENT ON COLUMN contabilidad.conciliacion_cierre.partidas IS 'Lo que quedó pendiente ese día, solo con identificadores e importes.';
