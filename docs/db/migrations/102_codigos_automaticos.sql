-- Los códigos internos los pone el sistema, no la persona.
--
-- Si el código llega vacío, la base lo completa. Si llega uno (migraciones, módulos propios, la
-- versión anterior de la pantalla), se respeta. Los códigos existentes no cambian.
--
--   cuenta           código del grupo + correlativo de tres cifras: 1.1.01.019
--   grupo de cuenta  código del grupo superior + correlativo: 1.1.11
--   lote             fecha de compra + correlativo del producto: 20261226-1 (igual que en Compras)
--   producto         P-00012 (igual que en Compras)
--   los demás        siglas + número de registro: SUC-4, CC-22, ROL-21
--
-- El valor por defecto '' solo indica que el dato no se exige: el trigger nunca lo deja vacío.
-- Se puede ejecutar varias veces.

CREATE OR REPLACE FUNCTION infraestructura.fn_codigo_por_registro()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_columna constant text := TG_ARGV[0];
  v_numero  constant text := to_jsonb(NEW) ->> TG_ARGV[1];
  v_base    constant text := TG_ARGV[2] || lpad(v_numero, GREATEST(TG_ARGV[3]::int, length(v_numero)), '0');
  v_codigo  text := v_base;
  v_intento int := 1;
  v_usado   boolean;
BEGIN
  IF btrim(COALESCE(to_jsonb(NEW) ->> v_columna, '')) <> '' THEN
    RETURN NEW;
  END IF;
  -- El número de registro no se repite; solo podría coincidir con un código escrito a mano.
  LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.%I WHERE %I = $1)', TG_TABLE_SCHEMA, TG_TABLE_NAME, v_columna)
      INTO v_usado USING v_codigo;
    EXIT WHEN NOT v_usado;
    v_intento := v_intento + 1;
    v_codigo := v_base || '-' || v_intento;
  END LOOP;
  RETURN jsonb_populate_record(NEW, jsonb_build_object(v_columna, v_codigo));
END $fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_codigo_de_cuenta()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_grupo  text;
  v_numero bigint;
BEGIN
  IF btrim(COALESCE(NEW.codigo, '')) <> '' THEN
    RETURN NEW;
  END IF;
  SELECT g.codigo INTO v_grupo FROM contabilidad.grupo_cuenta g WHERE g.id_grupo_cuenta = NEW.id_grupo_cuenta;
  IF v_grupo IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_cuenta_sin_grupo',
      MESSAGE = 'Elige el grupo de la cuenta: de él sale su código.';
  END IF;
  -- Dos altas a la vez en el mismo grupo esperan turno; la segunda ya ve el código de la primera.
  PERFORM pg_advisory_xact_lock(hashtext('codigo_de_cuenta'), hashtext(v_grupo));
  SELECT COALESCE(max(substr(c.codigo, length(v_grupo) + 2)::bigint), 0) + 1 INTO v_numero
    FROM contabilidad.cuenta c
   WHERE starts_with(c.codigo, v_grupo || '.') AND substr(c.codigo, length(v_grupo) + 2) ~ '^[0-9]{1,9}$';
  NEW.codigo := v_grupo || '.' || lpad(v_numero::text, GREATEST(3, length(v_numero::text)), '0');
  RETURN NEW;
END $fn$;

CREATE OR REPLACE FUNCTION contabilidad.fn_codigo_de_grupo()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_padre  text;
  v_numero bigint;
  v_cifras int;
BEGIN
  IF btrim(COALESCE(NEW.codigo, '')) <> '' THEN
    RETURN NEW;
  END IF;
  SELECT g.codigo INTO v_padre FROM contabilidad.grupo_cuenta g WHERE g.id_grupo_cuenta = NEW.id_parent;
  IF v_padre IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'ck_grupo_sin_superior',
      MESSAGE = 'Elige el grupo superior: de él sale su código y su lugar en el plan de cuentas.';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('codigo_de_grupo'), hashtext(v_padre));
  SELECT COALESCE(max(substr(g.codigo, length(v_padre) + 2)::bigint), 0) + 1 INTO v_numero
    FROM contabilidad.grupo_cuenta g
   WHERE starts_with(g.codigo, v_padre || '.') AND substr(g.codigo, length(v_padre) + 2) ~ '^[0-9]{1,9}$';
  -- El segundo nivel va sin cero (1.1, 5.16) y los siguientes con dos cifras (1.1.01).
  v_cifras := CASE WHEN strpos(v_padre, '.') = 0 THEN 1 ELSE 2 END;
  NEW.codigo := v_padre || '.' || lpad(v_numero::text, GREATEST(v_cifras, length(v_numero::text)), '0');
  RETURN NEW;
END $fn$;

CREATE OR REPLACE FUNCTION inventario.fn_codigo_de_lote()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  v_dia    constant text := to_char(NEW.fecha_compra, 'YYYYMMDD');
  v_numero bigint;
BEGIN
  -- Sin producto o sin fecha, la base ya avisa que faltan.
  IF btrim(COALESCE(NEW.lote_codigo, '')) <> '' OR v_dia IS NULL OR NEW.id_bien IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('codigo_de_lote'), hashtext(NEW.id_bien::text));
  SELECT COALESCE(max(substr(l.lote_codigo, 10)::bigint), 0) + 1 INTO v_numero
    FROM inventario.bien_lote l
   WHERE l.id_bien = NEW.id_bien AND starts_with(l.lote_codigo, v_dia || '-') AND substr(l.lote_codigo, 10) ~ '^[0-9]{1,6}$';
  NEW.lote_codigo := v_dia || '-' || v_numero;
  RETURN NEW;
END $fn$;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('administracion',  'departamento',   'codigo', 'id_departamento', 'DEP-', 1),
      ('administracion',  'posicion',       'codigo', 'id_posicion',     'CAR-', 1),
      ('infraestructura', 'sucursal',       'codigo', 'id_sucursal',     'SUC-', 1),
      ('infraestructura', 'edificio',       'codigo', 'id_edificio',     'EDI-', 1),
      ('infraestructura', 'tienda',         'codigo', 'id_tienda',       'TIE-', 1),
      ('contabilidad',    'centro_costo',   'codigo', 'id_centro_costo', 'CC-',  1),
      ('contabilidad',    'concepto_costo', 'codigo', 'id_concepto',     'CON-', 1),
      ('seguridad',       'rol',            'codigo', 'id_rol',          'ROL-', 1),
      ('inventario',      'bien',           'sku',    'id_bien',         'P-',   5)
    ) AS t(esquema, tabla, columna, id, siglas, cifras)
  LOOP
    EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN %I SET DEFAULT %L', r.esquema, r.tabla, r.columna, '');
    EXECUTE format(
      'CREATE OR REPLACE TRIGGER trg_codigo_automatico BEFORE INSERT ON %I.%I
         FOR EACH ROW EXECUTE FUNCTION infraestructura.fn_codigo_por_registro(%L, %L, %L, %L)',
      r.esquema, r.tabla, r.columna, r.id, r.siglas, r.cifras);
  END LOOP;
END $$;

ALTER TABLE contabilidad.cuenta ALTER COLUMN codigo SET DEFAULT '';
CREATE OR REPLACE TRIGGER trg_codigo_automatico BEFORE INSERT ON contabilidad.cuenta
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_codigo_de_cuenta();

ALTER TABLE contabilidad.grupo_cuenta ALTER COLUMN codigo SET DEFAULT '';
CREATE OR REPLACE TRIGGER trg_codigo_automatico BEFORE INSERT ON contabilidad.grupo_cuenta
  FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_codigo_de_grupo();

ALTER TABLE inventario.bien_lote ALTER COLUMN lote_codigo SET DEFAULT '';
CREATE OR REPLACE TRIGGER trg_codigo_automatico BEFORE INSERT ON inventario.bien_lote
  FOR EACH ROW EXECUTE FUNCTION inventario.fn_codigo_de_lote();
