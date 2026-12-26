-- 083_permisos_de_la_gestion.sql
-- Propósito:
--   Permisos de la gestión contable y su reparto por rol, copiados de `src/common/permisos/`.
--   El contador confirma y cierra; reabrir es solo de dirección y nunca de quien cerró (080).
--
-- Solo agrega: a nadie se le quita nada. Idempotente.

CREATE TEMP TABLE tmp_permiso_gestion (codigo text PRIMARY KEY, descripcion text, roles text[]) ON COMMIT DROP;
INSERT INTO tmp_permiso_gestion VALUES
  ('CONTABILIDAD.GESTION.CERRAR', 'Cerrar una gestión contable y abrir la siguiente',
   '{CONTADOR, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL}'),
  ('CONTABILIDAD.GESTION.GESTIONAR', 'Crear la gestión, corregir la apertura, registrar ajustes y confirmar la lista de control',
   '{CONTADOR, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL}'),
  ('CONTABILIDAD.GESTION.READ', 'Ver la gestión contable, su apertura y su cierre',
   '{DIRECCION, ADMINISTRACION, CONTADOR, AUDITOR_LECTURA, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL, AUXILIAR_CONTABLE, REPORTERIA_CONTABLE}'),
  ('CONTABILIDAD.GESTION.REABRIR', 'Autorizar la reapertura de una gestión cerrada (solo dirección)', '{DIRECCION}');

-- Un permiso creado en la instalación con el mismo código no se fusiona: quien lo tenga recibiría
-- de golpe esta función. Conserva sus asignaciones con otro código.
DO $do$
DECLARE
  p record;
BEGIN
  IF EXISTS (SELECT 1 FROM seguridad.permiso previo JOIN tmp_permiso_gestion nuevo USING (codigo)
              WHERE codigo = 'CONTABILIDAD.GESTION.CERRAR' AND previo.descripcion LIKE '%' || nuevo.descripcion) THEN
    RETURN;
  END IF;
  FOR p IN SELECT id_permiso, codigo FROM seguridad.permiso WHERE codigo IN (SELECT codigo FROM tmp_permiso_gestion) LOOP
    UPDATE seguridad.permiso SET codigo = format('%s_PROPIO_%s', p.codigo, p.id_permiso) WHERE id_permiso = p.id_permiso;
    RAISE WARNING 'Ya existía un permiso % en esta instalación: conserva sus asignaciones como %_PROPIO_%.', p.codigo, p.codigo, p.id_permiso;
  END LOOP;
END $do$;

INSERT INTO seguridad.permiso (codigo, descripcion, modulo)
SELECT codigo, descripcion, split_part(codigo, '.', 1) FROM tmp_permiso_gestion
ON CONFLICT (codigo) DO UPDATE SET descripcion = EXCLUDED.descripcion, estado_registro = 'Activo';

INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
SELECT r.id_rol, p.id_permiso
  FROM tmp_permiso_gestion t
  JOIN seguridad.permiso p ON p.codigo = t.codigo
  JOIN seguridad.rol r ON r.codigo = ANY (t.roles) AND r.clase <> 'PERSONALIZADO'
ON CONFLICT (id_rol, id_permiso) DO NOTHING;
