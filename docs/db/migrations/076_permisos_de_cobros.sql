-- 076_permisos_de_cobros.sql
-- Propósito:
--   Permisos de cobros, paquetes, deudas y liquidaciones, y su reparto por rol, copiados de
--   `src/common/permisos/`. Solo agrega: a nadie se le quita nada.
--
--   Mover dinero es del contador; dirección, administración y auditoría lo consultan. Los paquetes los
--   venden además caja y administración, y el contador confirma ese dinero. El tutor ve el efectivo que
--   él mismo debe entregar.
--   Acordar un precio al agendar es de coordinación y administración; autorizar lo que pasa del
--   límite sigue siendo de quien ya lo tenía. Quien hoy autoriza conserva también lo de acordar.
-- Idempotente.

CREATE TEMP TABLE tmp_permiso_cobros (codigo text PRIMARY KEY, descripcion text, roles text[]) ON COMMIT DROP;
INSERT INTO tmp_permiso_cobros VALUES
  ('CONTABILIDAD.CUADRE.READ', 'Ver el cuadre de deudas, paquetes y tutores con el mayor',
   '{DIRECCION, ADMINISTRACION, CONTADOR, AUDITOR_LECTURA, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL, AUXILIAR_CONTABLE}'),
  ('CONTABILIDAD.DECLARACION.CONFIRMAR', 'Contar, confirmar u observar lo que declaran los tutores',
   '{CONTADOR, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL}'),
  ('CONTABILIDAD.DECLARACION.READ', 'Ver lo que declaran los tutores y el efectivo que tienen',
   '{DIRECCION, ADMINISTRACION, CONTADOR, AUDITOR_LECTURA, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL, AUXILIAR_CONTABLE}'),
  ('CONTABILIDAD.DEUDA_ALUMNO.COBRAR', 'Cobrar la deuda de un alumno',
   '{CONTADOR, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL}'),
  ('CONTABILIDAD.DEUDA_ALUMNO.READ', 'Ver las deudas y el estado de cuenta de los alumnos',
   '{DIRECCION, ADMINISTRACION, CONTADOR, AUDITOR_LECTURA, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL, AUXILIAR_CONTABLE}'),
  ('CONTABILIDAD.LIQUIDACION.GESTIONAR', 'Preparar, aprobar y pagar la liquidación de un tutor',
   '{CONTADOR, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL}'),
  ('CONTABILIDAD.PAQUETE.READ', 'Ver los paquetes de horas vendidos y su kardex',
   '{DIRECCION, ADMINISTRACION, CONTADOR, AUDITOR_LECTURA, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL, AUXILIAR_CONTABLE}'),
  ('CONTABILIDAD.PAQUETE.VENDER', 'Vender paquetes de horas y corregir sus propias ventas',
   '{DIRECCION, ADMINISTRACION, CONTADOR, CAJERO, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL, ENCARGADO_TIENDA}'),
  ('SERVICIOS_EDUCATIVOS.DESCUENTO.ACORDAR', 'Acordar el precio de un alumno al agendar',
   '{DIRECCION, ADMINISTRACION, COORDINADOR_ACADEMICO, SUPER_ADMIN, ADMIN_GENERAL, DIRECTOR_ACADEMICO}'),
  ('SERVICIOS_EDUCATIVOS.MOTIVO_REBAJA.CREATE', 'Crear motivo rebaja',
   '{DIRECCION, ADMINISTRACION, SUPER_ADMIN, ADMIN_GENERAL}'),
  ('SERVICIOS_EDUCATIVOS.MOTIVO_REBAJA.READ', 'Ver motivo rebaja',
   '{DIRECCION, ADMINISTRACION, COORDINADOR_ACADEMICO, AUDITOR_LECTURA, SUPER_ADMIN, ADMIN_GENERAL, DIRECTOR_ACADEMICO}'),
  ('SERVICIOS_EDUCATIVOS.MOTIVO_REBAJA.UPDATE', 'Editar motivo rebaja',
   '{DIRECCION, ADMINISTRACION, SUPER_ADMIN, ADMIN_GENERAL}'),
  ('TUTORIA.EFECTIVO.VER', 'Ver el efectivo que debo entregar',
   '{TUTOR_DOCENTE}');

-- Un permiso creado en la instalación con el mismo código no se fusiona: quien lo tenga recibiría
-- de golpe esta función. Conserva sus asignaciones con otro código.
DO $do$
DECLARE
  p record;
BEGIN
  IF EXISTS (SELECT 1 FROM seguridad.permiso previo JOIN tmp_permiso_cobros nuevo USING (codigo)
              WHERE codigo = 'TUTORIA.EFECTIVO.VER' AND previo.descripcion LIKE '%' || nuevo.descripcion) THEN
    RETURN;
  END IF;
  FOR p IN SELECT id_permiso, codigo FROM seguridad.permiso WHERE codigo IN (SELECT codigo FROM tmp_permiso_cobros) LOOP
    UPDATE seguridad.permiso SET codigo = format('%s_PROPIO_%s', p.codigo, p.id_permiso) WHERE id_permiso = p.id_permiso;
    RAISE WARNING 'Ya existía un permiso % en esta instalación: conserva sus asignaciones como %_PROPIO_%.', p.codigo, p.codigo, p.id_permiso;
  END LOOP;
END $do$;

INSERT INTO seguridad.permiso (codigo, descripcion, modulo)
SELECT codigo, descripcion, split_part(codigo, '.', 1) FROM tmp_permiso_cobros
ON CONFLICT (codigo) DO UPDATE SET descripcion = EXCLUDED.descripcion, estado_registro = 'Activo';

INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
SELECT r.id_rol, p.id_permiso
  FROM tmp_permiso_cobros t
  JOIN seguridad.permiso p ON p.codigo = t.codigo
  JOIN seguridad.rol r ON r.codigo = ANY (t.roles) AND r.clase <> 'PERSONALIZADO'
ON CONFLICT (id_rol, id_permiso) DO NOTHING;

-- Quien ya autorizaba descuentos los escribía al agendar: conserva las dos cosas, también si su rol
-- es propio de la instalación o el permiso lo tiene (o se le negó) a título personal.
INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
SELECT rp.id_rol, nuevo.id_permiso
  FROM seguridad.rol_permiso rp JOIN seguridad.permiso previo ON previo.id_permiso = rp.id_permiso
  JOIN seguridad.permiso nuevo ON nuevo.codigo = 'SERVICIOS_EDUCATIVOS.DESCUENTO.ACORDAR'
 WHERE previo.codigo = 'SERVICIOS_EDUCATIVOS.DESCUENTO.AUTORIZAR'
ON CONFLICT (id_rol, id_permiso) DO NOTHING;
INSERT INTO seguridad.usuario_permiso (id_persona, id_permiso, permitido)
SELECT up.id_persona, nuevo.id_permiso, up.permitido
  FROM seguridad.usuario_permiso up JOIN seguridad.permiso previo ON previo.id_permiso = up.id_permiso
  JOIN seguridad.permiso nuevo ON nuevo.codigo = 'SERVICIOS_EDUCATIVOS.DESCUENTO.ACORDAR'
 WHERE previo.codigo = 'SERVICIOS_EDUCATIVOS.DESCUENTO.AUTORIZAR'
ON CONFLICT (id_persona, id_permiso) DO NOTHING;

-- Para vender un paquete hay que elegir al alumno. El cajero ya podía; quien lleva la tienda, no.
INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
SELECT r.id_rol, p.id_permiso FROM seguridad.rol r CROSS JOIN seguridad.permiso p
 WHERE r.codigo = 'ENCARGADO_TIENDA' AND r.clase <> 'PERSONALIZADO' AND p.codigo = 'PERSONAS.SELECTOR.READ'
ON CONFLICT (id_rol, id_permiso) DO NOTHING;
