-- 086_permisos_de_la_conciliacion.sql
-- Propósito:
--   Permisos de la conciliación bancaria y su reparto por rol, copiados de `src/common/permisos/`.
--   El contador concilia y cierra; reabrir es solo de dirección y nunca de quien cerró (084).
--
-- Solo agrega: a nadie se le quita nada. Idempotente.

CREATE TEMP TABLE tmp_permiso_conciliacion (codigo text PRIMARY KEY, descripcion text, roles text[]) ON COMMIT DROP;
INSERT INTO tmp_permiso_conciliacion VALUES
  ('CONTABILIDAD.CONCILIACION.GESTIONAR', 'Subir extractos del banco, emparejar, registrar lo que falta y cerrar el mes conciliado',
   '{CONTADOR, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL}'),
  ('CONTABILIDAD.CONCILIACION.READ', 'Ver los extractos del banco y su conciliación',
   '{DIRECCION, CONTADOR, AUDITOR_LECTURA, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL}'),
  ('CONTABILIDAD.CONCILIACION.REABRIR', 'Autorizar la reapertura de un mes conciliado (solo dirección)', '{DIRECCION}');

-- Un permiso creado en la instalación con el mismo código no se fusiona: quien lo tenga recibiría
-- de golpe esta función. Conserva sus asignaciones con otro código.
DO $do$
DECLARE
  p record;
BEGIN
  IF EXISTS (SELECT 1 FROM seguridad.permiso previo JOIN tmp_permiso_conciliacion nuevo USING (codigo)
              WHERE codigo = 'CONTABILIDAD.CONCILIACION.GESTIONAR' AND previo.descripcion LIKE '%' || nuevo.descripcion) THEN
    RETURN;
  END IF;
  FOR p IN SELECT id_permiso, codigo FROM seguridad.permiso WHERE codigo IN (SELECT codigo FROM tmp_permiso_conciliacion) LOOP
    UPDATE seguridad.permiso SET codigo = format('%s_PROPIO_%s', p.codigo, p.id_permiso) WHERE id_permiso = p.id_permiso;
    RAISE WARNING 'Ya existía un permiso % en esta instalación: conserva sus asignaciones como %_PROPIO_%.', p.codigo, p.codigo, p.id_permiso;
  END LOOP;
END $do$;

INSERT INTO seguridad.permiso (codigo, descripcion, modulo)
SELECT codigo, descripcion, split_part(codigo, '.', 1) FROM tmp_permiso_conciliacion
ON CONFLICT (codigo) DO UPDATE SET descripcion = EXCLUDED.descripcion, estado_registro = 'Activo';

INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
SELECT r.id_rol, p.id_permiso
  FROM tmp_permiso_conciliacion t
  JOIN seguridad.permiso p ON p.codigo = t.codigo
  JOIN seguridad.rol r ON r.codigo = ANY (t.roles) AND r.clase <> 'PERSONALIZADO'
ON CONFLICT (id_rol, id_permiso) DO NOTHING;
