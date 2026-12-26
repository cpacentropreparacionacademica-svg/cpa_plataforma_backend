-- 056_permisos_del_cierre_de_caja.sql
-- Propósito:
--   Permisos del cierre de caja y su reparto por rol, copiados de `src/common/permisos/`.
--   Quien vende cierra su propia caja; el contador ve y revisa las de todos; reabrir es solo
--   de dirección, como los periodos. Nadie revisa ni reabre la suya: lo impide la base (055).
--
-- Solo agrega: a nadie se le quita nada. Idempotente.

CREATE TEMP TABLE tmp_permiso_cierre (codigo text PRIMARY KEY, descripcion text, roles text[]) ON COMMIT DROP;
INSERT INTO tmp_permiso_cierre VALUES
  ('CAJA.CIERRES.REABRIR', 'Autorizar la reapertura de un cierre de caja (solo dirección)', '{DIRECCION}'),
  ('CAJA.CIERRES.REVISAR', 'Marcar como revisado un cierre de caja',
   '{CONTADOR, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL}'),
  ('CAJA.CIERRES.VER', 'Ver los cierres de caja de todos',
   '{DIRECCION, ADMINISTRACION, CONTADOR, AUDITOR_LECTURA, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL, AUXILIAR_CONTABLE}'),
  ('CAJA.MI_CIERRE.CERRAR', 'Cerrar mi caja y declarar lo contado',
   '{DIRECCION, ADMINISTRACION, CAJERO, CONTADOR_GENERAL, ENCARGADO_TIENDA}');

-- Un permiso creado en la instalación con el mismo código no se fusiona: quien lo tenga recibiría
-- de golpe esta función. Conserva sus asignaciones con otro código.
DO $do$
DECLARE
  p record;
BEGIN
  IF EXISTS (SELECT 1 FROM seguridad.permiso previo JOIN tmp_permiso_cierre nuevo USING (codigo)
              WHERE codigo = 'CAJA.MI_CIERRE.CERRAR' AND previo.descripcion LIKE '%' || nuevo.descripcion) THEN
    RETURN;
  END IF;
  FOR p IN SELECT id_permiso, codigo FROM seguridad.permiso WHERE codigo IN (SELECT codigo FROM tmp_permiso_cierre) LOOP
    UPDATE seguridad.permiso SET codigo = format('%s_PROPIO_%s', p.codigo, p.id_permiso) WHERE id_permiso = p.id_permiso;
    RAISE WARNING 'Ya existía un permiso % en esta instalación: conserva sus asignaciones como %_PROPIO_%.', p.codigo, p.codigo, p.id_permiso;
  END LOOP;
END $do$;

INSERT INTO seguridad.permiso (codigo, descripcion, modulo)
SELECT codigo, descripcion, split_part(codigo, '.', 1) FROM tmp_permiso_cierre
ON CONFLICT (codigo) DO UPDATE SET descripcion = EXCLUDED.descripcion, estado_registro = 'Activo';

INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
SELECT r.id_rol, p.id_permiso
  FROM tmp_permiso_cierre t
  JOIN seguridad.permiso p ON p.codigo = t.codigo
  JOIN seguridad.rol r ON r.codigo = ANY (t.roles) AND r.clase <> 'PERSONALIZADO'
ON CONFLICT (id_rol, id_permiso) DO NOTHING;

UPDATE seguridad.rol r SET descripcion = d.descripcion
  FROM (VALUES
    ('DIRECCION', 'Ve todo, administra personas y accesos, consulta la auditoría y es quien autoriza reabrir un periodo o un cierre de caja. No registra asientos.'),
    ('CONTADOR', 'Registra y anula documentos contables, revisa los cierres de caja y cierra periodos. No administra usuarios ni reabre.'),
    ('CAJERO', 'Vende en tienda, cierra su caja y ve solo sus propias ventas y cobros.')) AS d(codigo, descripcion)
 WHERE r.codigo = d.codigo AND r.descripcion IS DISTINCT FROM d.descripcion;
