-- 030_permiso_exportacion_contable.sql
--
-- La exportación de movimientos contables pasa a exigir REPORTERIA.CONTABILIDAD.READ.
-- Auxiliar contable y Auditor de lectura ya consultan el libro diario —los mismos
-- movimientos— pero no tenían este código. Se les asigna para que sigan viendo lo que
-- su función ya les permite; ningún otro rol gana acceso.
--
-- Idempotente.

INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
SELECT r.id_rol, p.id_permiso
  FROM seguridad.rol r
  JOIN seguridad.permiso p ON p.codigo = 'REPORTERIA.CONTABILIDAD.READ'
 WHERE r.codigo IN ('AUXILIAR_CONTABLE', 'AUDITOR_LECTURA')
ON CONFLICT (id_rol, id_permiso) DO NOTHING;
