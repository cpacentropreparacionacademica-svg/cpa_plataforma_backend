-- 074_cuentas_de_cobros.sql
-- Propósito:
--   Las cuentas que usan los asientos de cobros, paquetes y liquidaciones, como configuración que
--   el contador cambia en «Cuentas operativas». `por_confirmar` marca las que se eligieron aquí
--   con un criterio razonable y que él todavía no revisó.
--
--   Para los descuentos se activa la cuenta 4.4.001, que ya existía en el plan y resta de los
--   ingresos. Lo que un alumno paga de más va al grupo 2.1.07, que también existía: cada alumno
--   tendrá ahí su cuenta la primera vez que haga falta. El resto usa cuentas activas. No se crea
--   ninguna cuenta ni se define ningún impuesto.
-- Idempotente: si la configuración ya existe, respeta la cuenta elegida.

SELECT infraestructura.fn_bloquear_para_migrar(ARRAY['contabilidad.grupo_cuenta', 'contabilidad.cuenta',
  'contabilidad.configuracion_cuenta_operativa'], 'ACCESS EXCLUSIVE');

ALTER TABLE contabilidad.configuracion_cuenta_operativa ADD COLUMN IF NOT EXISTS por_confirmar boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN contabilidad.configuracion_cuenta_operativa.por_confirmar IS 'Valor inicial que el contador todavía no revisó.';

UPDATE contabilidad.grupo_cuenta SET estado_registro = 'Activo'
 WHERE codigo IN ('4.4', '2.1.07') AND estado_registro <> 'Activo'
   AND NOT EXISTS (SELECT 1 FROM contabilidad.configuracion_cuenta_operativa WHERE codigo = 'INGRESO_DESCUENTO_CLASE');
UPDATE contabilidad.cuenta SET estado_registro = 'Activo'
 WHERE codigo = '4.4.001' AND estado_registro <> 'Activo'
   AND NOT EXISTS (SELECT 1 FROM contabilidad.configuracion_cuenta_operativa WHERE codigo = 'INGRESO_DESCUENTO_CLASE');

INSERT INTO contabilidad.configuracion_cuenta_operativa (codigo, nombre, descripcion, id_cuenta, es_obligatoria, por_confirmar)
SELECT v.codigo, v.nombre, v.descripcion, c.id_cuenta, true, true
  FROM (VALUES
    ('INGRESO_DESCUENTO_CLASE', 'Descuentos autorizados en clases', 'Resta del ingreso cuando se confirma una clase con descuento.', '4.4.001'),
    ('INGRESO_SOBRANTE_CAJA', 'Sobrantes de caja', 'Efectivo que un tutor entrega de más sobre lo declarado.', '4.2.02.001'),
    ('INGRESO_PAQUETE_VENCIDO', 'Horas de paquete vencidas', 'Horas pagadas que el alumno no usó antes del vencimiento.', '4.1.03.001'),
    ('GASTO_HONORARIO_TUTOR', 'Honorarios de tutores', 'Devengo de la liquidación de cada tutor.', '5.1.001')
  ) AS v(codigo, nombre, descripcion, cuenta)
  JOIN contabilidad.cuenta c ON c.codigo = v.cuenta
ON CONFLICT (codigo) DO NOTHING;
