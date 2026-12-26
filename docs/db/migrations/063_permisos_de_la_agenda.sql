-- 063_permisos_de_la_agenda.sql
-- Propósito:
--   Permisos del calendario y su reparto por rol, copiados de `src/common/permisos/`.
--
--   Solo agrega: a nadie se le quita nada. «Iniciar o cerrar en lugar del tutor» es de
--   coordinación por decisión del dueño; administración asigna ese rol, pero no lo ejerce.
-- Idempotente.

CREATE TEMP TABLE tmp_permiso_agenda (codigo text PRIMARY KEY, descripcion text, roles text[]) ON COMMIT DROP;
INSERT INTO tmp_permiso_agenda VALUES
  ('SERVICIOS_EDUCATIVOS.AGENDA_REGLA.CREATE', 'Crear agenda regla',
   '{DIRECCION, ADMINISTRACION, SUPER_ADMIN, ADMIN_GENERAL}'),
  ('SERVICIOS_EDUCATIVOS.AGENDA_REGLA.READ', 'Ver agenda regla',
   '{DIRECCION, ADMINISTRACION, COORDINADOR_ACADEMICO, AUDITOR_LECTURA, SUPER_ADMIN, ADMIN_GENERAL, DIRECTOR_ACADEMICO}'),
  ('SERVICIOS_EDUCATIVOS.AGENDA_REGLA.UPDATE', 'Editar agenda regla',
   '{DIRECCION, ADMINISTRACION, SUPER_ADMIN, ADMIN_GENERAL}'),
  ('SERVICIOS_EDUCATIVOS.CITA.CANCEL', 'Cancelar citas de cualquier tutor',
   '{DIRECCION, ADMINISTRACION, COORDINADOR_ACADEMICO, SUPER_ADMIN, ADMIN_GENERAL, DIRECTOR_ACADEMICO}'),
  ('SERVICIOS_EDUCATIVOS.CITA.CREATE', 'Agendar citas de cualquier tutor',
   '{DIRECCION, ADMINISTRACION, COORDINADOR_ACADEMICO, SUPER_ADMIN, ADMIN_GENERAL, DIRECTOR_ACADEMICO}'),
  ('SERVICIOS_EDUCATIVOS.CITA.DICTAR_POR_TUTOR', 'Iniciar o cerrar una clase en lugar del tutor, con motivo',
   '{COORDINADOR_ACADEMICO, SUPER_ADMIN, ADMIN_GENERAL, DIRECTOR_ACADEMICO}'),
  ('SERVICIOS_EDUCATIVOS.CITA.READ', 'Ver el calendario de todos',
   '{DIRECCION, ADMINISTRACION, COORDINADOR_ACADEMICO, CONTADOR, AUDITOR_LECTURA, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL, DIRECTOR_ACADEMICO}'),
  ('SERVICIOS_EDUCATIVOS.CITA.REGISTRAR_PASADA', 'Registrar una clase que ya pasó, con motivo',
   '{COORDINADOR_ACADEMICO, SUPER_ADMIN, ADMIN_GENERAL, DIRECTOR_ACADEMICO}'),
  ('SERVICIOS_EDUCATIVOS.CITA.UPDATE', 'Mover y editar citas de cualquier tutor',
   '{DIRECCION, ADMINISTRACION, COORDINADOR_ACADEMICO, SUPER_ADMIN, ADMIN_GENERAL, DIRECTOR_ACADEMICO}'),
  ('SERVICIOS_EDUCATIVOS.DESCUENTO.AUTORIZAR', 'Autorizar el descuento de un alumno en una clase',
   '{DIRECCION, ADMINISTRACION, SUPER_ADMIN, ADMIN_GENERAL}'),
  ('SERVICIOS_EDUCATIVOS.DISPONIBILIDAD.UPDATE', 'Editar disponibilidad y bloqueos de tutores y aulas',
   '{DIRECCION, ADMINISTRACION, COORDINADOR_ACADEMICO, SUPER_ADMIN, ADMIN_GENERAL, DIRECTOR_ACADEMICO}'),
  ('SERVICIOS_EDUCATIVOS.FERIADO.UPDATE', 'Registrar feriados',
   '{DIRECCION, ADMINISTRACION, COORDINADOR_ACADEMICO, SUPER_ADMIN, ADMIN_GENERAL, DIRECTOR_ACADEMICO}'),
  ('SERVICIOS_EDUCATIVOS.MOTIVO_CANCELACION.CREATE', 'Crear motivo cancelacion',
   '{DIRECCION, ADMINISTRACION, SUPER_ADMIN, ADMIN_GENERAL}'),
  ('SERVICIOS_EDUCATIVOS.MOTIVO_CANCELACION.READ', 'Ver motivo cancelacion',
   '{DIRECCION, ADMINISTRACION, COORDINADOR_ACADEMICO, AUDITOR_LECTURA, SUPER_ADMIN, ADMIN_GENERAL, DIRECTOR_ACADEMICO}'),
  ('SERVICIOS_EDUCATIVOS.MOTIVO_CANCELACION.UPDATE', 'Editar motivo cancelacion',
   '{DIRECCION, ADMINISTRACION, SUPER_ADMIN, ADMIN_GENERAL}'),
  ('SERVICIOS_EDUCATIVOS.TARIFA_CLASE.CREATE', 'Crear tarifa clase',
   '{DIRECCION, ADMINISTRACION, SUPER_ADMIN, ADMIN_GENERAL}'),
  ('SERVICIOS_EDUCATIVOS.TARIFA_CLASE.READ', 'Ver tarifa clase',
   '{DIRECCION, ADMINISTRACION, COORDINADOR_ACADEMICO, CONTADOR, AUDITOR_LECTURA, SUPER_ADMIN, ADMIN_GENERAL, CONTADOR_GENERAL, DIRECTOR_ACADEMICO}'),
  ('SERVICIOS_EDUCATIVOS.TARIFA_CLASE.UPDATE', 'Editar tarifa clase',
   '{DIRECCION, ADMINISTRACION, SUPER_ADMIN, ADMIN_GENERAL}'),
  ('TUTORIA.CITAS.CANCELAR', 'Cancelar mis citas',
   '{TUTOR_DOCENTE}'),
  ('TUTORIA.CITAS.CREAR', 'Agendar mis citas',
   '{TUTOR_DOCENTE}'),
  ('TUTORIA.CITAS.DICTAR', 'Iniciar y cerrar mis citas',
   '{TUTOR_DOCENTE}'),
  ('TUTORIA.CITAS.EDITAR', 'Mover y editar mis citas',
   '{TUTOR_DOCENTE}'),
  ('TUTORIA.CITAS.VER', 'Ver mi calendario',
   '{TUTOR_DOCENTE}'),
  ('TUTORIA.DISPONIBILIDAD.EDITAR', 'Editar mi disponibilidad y mis bloqueos',
   '{TUTOR_DOCENTE}');

-- Un permiso creado en la instalación con el mismo código no se fusiona: quien lo tenga recibiría
-- de golpe esta función. Conserva sus asignaciones con otro código.
DO $do$
DECLARE
  p record;
BEGIN
  IF EXISTS (SELECT 1 FROM seguridad.permiso previo JOIN tmp_permiso_agenda nuevo USING (codigo)
              WHERE codigo = 'TUTORIA.CITAS.VER' AND previo.descripcion LIKE '%' || nuevo.descripcion) THEN
    RETURN;
  END IF;
  FOR p IN SELECT id_permiso, codigo FROM seguridad.permiso WHERE codigo IN (SELECT codigo FROM tmp_permiso_agenda) LOOP
    UPDATE seguridad.permiso SET codigo = format('%s_PROPIO_%s', p.codigo, p.id_permiso) WHERE id_permiso = p.id_permiso;
    RAISE WARNING 'Ya existía un permiso % en esta instalación: conserva sus asignaciones como %_PROPIO_%.', p.codigo, p.codigo, p.id_permiso;
  END LOOP;
END $do$;

INSERT INTO seguridad.permiso (codigo, descripcion, modulo)
SELECT codigo, descripcion, split_part(codigo, '.', 1) FROM tmp_permiso_agenda
ON CONFLICT (codigo) DO UPDATE SET descripcion = EXCLUDED.descripcion, estado_registro = 'Activo';

INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
SELECT r.id_rol, p.id_permiso
  FROM tmp_permiso_agenda t
  JOIN seguridad.permiso p ON p.codigo = t.codigo
  JOIN seguridad.rol r ON r.codigo = ANY (t.roles) AND r.clase <> 'PERSONALIZADO'
ON CONFLICT (id_rol, id_permiso) DO NOTHING;
