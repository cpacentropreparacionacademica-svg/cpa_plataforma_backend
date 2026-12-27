-- 116_permisos_de_cobranza.sql
-- Propósito:
--   Permisos para crear un cargo (114) y para anotar el seguimiento de cobranza (115), y su reparto por rol,
--   copiados de `src/common/permisos/`. El cajero deja debiendo lo que vende, pero no crea cargos.
--   Coordinación anota lo que habló con un alumno; no por eso ve la lista de deudas.
--
-- Solo agrega: a nadie se le quita nada. Idempotente.

CREATE TEMP TABLE tmp_permiso_cobranza (codigo text PRIMARY KEY, descripcion text, roles text[]) ON COMMIT DROP;
INSERT INTO tmp_permiso_cobranza VALUES
  ('CAJA.CARGO.CREAR', 'Cobrar algo fuera del catálogo y registrar deudas anteriores al sistema',
   '{ADMINISTRACION, CONTADOR, CONTADOR_GENERAL, ADMIN_GENERAL, SUPER_ADMIN, DIRECCION}'),
  ('CONTABILIDAD.COBRANZA.GESTIONAR', 'Anotar lo que se habló con un alumno que debe y ver ese historial',
   '{CONTADOR, CONTADOR_GENERAL, ADMINISTRACION, COORDINADOR_ACADEMICO, ADMIN_GENERAL, SUPER_ADMIN, DIRECCION}');

-- Un permiso creado en la instalación con el mismo código no se fusiona: quien lo tenga recibiría
-- de golpe esta función. Conserva sus asignaciones con otro código.
DO $do$
DECLARE
  p record;
BEGIN
  IF EXISTS (SELECT 1 FROM seguridad.permiso previo JOIN tmp_permiso_cobranza nuevo USING (codigo)
              WHERE codigo = 'CAJA.CARGO.CREAR' AND previo.descripcion LIKE '%' || nuevo.descripcion) THEN
    RETURN;
  END IF;
  FOR p IN SELECT id_permiso, codigo FROM seguridad.permiso WHERE codigo IN (SELECT codigo FROM tmp_permiso_cobranza) LOOP
    UPDATE seguridad.permiso SET codigo = format('%s_PROPIO_%s', p.codigo, p.id_permiso) WHERE id_permiso = p.id_permiso;
    RAISE WARNING 'Ya existía un permiso % en esta instalación: conserva sus asignaciones como %_PROPIO_%.', p.codigo, p.codigo, p.id_permiso;
  END LOOP;
END $do$;

INSERT INTO seguridad.permiso (codigo, descripcion, modulo)
SELECT codigo, descripcion, split_part(codigo, '.', 1) FROM tmp_permiso_cobranza
ON CONFLICT (codigo) DO UPDATE SET descripcion = EXCLUDED.descripcion, estado_registro = 'Activo';

INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
SELECT r.id_rol, p.id_permiso
  FROM tmp_permiso_cobranza t
  JOIN seguridad.permiso p ON p.codigo = t.codigo
  JOIN seguridad.rol r ON r.codigo = ANY (t.roles) AND r.clase <> 'PERSONALIZADO'
ON CONFLICT (id_rol, id_permiso) DO NOTHING;
