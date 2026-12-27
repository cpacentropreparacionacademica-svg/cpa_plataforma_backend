-- 109_permisos_del_cobro_unico.sql
-- Propósito:
--   Permisos del cobro único, la rebaja y el castigo (106) y su reparto por rol, copiados de
--   `src/common/permisos/`. Revisar un cobro usa el permiso que ya existía para confirmar declaraciones.
--   Aprobar un castigo es solo de dirección y nunca de quien lo propuso.
--
-- Solo agrega: a nadie se le quita nada. Idempotente.

CREATE TEMP TABLE tmp_permiso_cobro (codigo text PRIMARY KEY, descripcion text, roles text[]) ON COMMIT DROP;
INSERT INTO tmp_permiso_cobro VALUES
  ('CAJA.COBRO.REGISTRAR', 'Cobrar en caja y corregir o anular mis cobros antes de su revisión',
   '{CAJERO, ENCARGADO_TIENDA, ADMINISTRACION, CONTADOR, CONTADOR_GENERAL, ADMIN_GENERAL, SUPER_ADMIN, DIRECCION}'),
  ('CAJA.COBRO.VER', 'Ver los cobros que registré',
   '{CAJERO, ENCARGADO_TIENDA, ADMINISTRACION, CONTADOR, CONTADOR_GENERAL, ADMIN_GENERAL, SUPER_ADMIN, DIRECCION}'),
  ('CONTABILIDAD.CASTIGO.PROPONER', 'Proponer que una deuda se dé por perdida', '{CONTADOR, CONTADOR_GENERAL, ADMIN_GENERAL, SUPER_ADMIN}'),
  ('CONTABILIDAD.CASTIGO.APROBAR', 'Aprobar que una deuda se dé por perdida (solo dirección)', '{DIRECCION}');

-- Un permiso creado en la instalación con el mismo código no se fusiona: quien lo tenga recibiría
-- de golpe esta función. Conserva sus asignaciones con otro código.
DO $do$
DECLARE
  p record;
BEGIN
  IF EXISTS (SELECT 1 FROM seguridad.permiso previo JOIN tmp_permiso_cobro nuevo USING (codigo)
              WHERE codigo = 'CAJA.COBRO.REGISTRAR' AND previo.descripcion LIKE '%' || nuevo.descripcion) THEN
    RETURN;
  END IF;
  FOR p IN SELECT id_permiso, codigo FROM seguridad.permiso WHERE codigo IN (SELECT codigo FROM tmp_permiso_cobro) LOOP
    UPDATE seguridad.permiso SET codigo = format('%s_PROPIO_%s', p.codigo, p.id_permiso) WHERE id_permiso = p.id_permiso;
    RAISE WARNING 'Ya existía un permiso % en esta instalación: conserva sus asignaciones como %_PROPIO_%.', p.codigo, p.codigo, p.id_permiso;
  END LOOP;
END $do$;

INSERT INTO seguridad.permiso (codigo, descripcion, modulo)
SELECT codigo, descripcion, split_part(codigo, '.', 1) FROM tmp_permiso_cobro
ON CONFLICT (codigo) DO UPDATE SET descripcion = EXCLUDED.descripcion, estado_registro = 'Activo';

INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
SELECT r.id_rol, p.id_permiso
  FROM tmp_permiso_cobro t
  JOIN seguridad.permiso p ON p.codigo = t.codigo
  JOIN seguridad.rol r ON r.codigo = ANY (t.roles) AND r.clase <> 'PERSONALIZADO'
ON CONFLICT (id_rol, id_permiso) DO NOTHING;
