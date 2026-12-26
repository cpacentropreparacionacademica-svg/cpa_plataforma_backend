-- Base en la versión 030 con lo que un sistema en uso acumula: cobros dobles, saldos
-- negativos, periodos solapados, motivos fuera de lista, importes imposibles. Datos ficticios.
-- `replica` desactiva triggers y claves foráneas: es la forma de dejar datos que hoy no entrarían.
SET session_replication_role = replica;

INSERT INTO persona.persona (id_persona, nombres, apellidos) SELECT 810000 + n, 'Alumno', 'Antiguo' FROM generate_series(1, 50) n;
INSERT INTO persona.persona_estudiante (id_persona, tipo, carrera, anio_ingreso)
SELECT 810000 + n, 'UNIVERSITARIO', 'Derecho', 2025 FROM generate_series(1, 40) n;
INSERT INTO persona.persona_tutor (id_tutor, id_persona, pago_por_hora, nivel_experiencia, tipo_estudiante_especialidad)
VALUES (810001, 810050, 45, 'SENIOR', 'UNIVERSITARIO');
INSERT INTO infraestructura.sucursal (id_sucursal, codigo, nombre) VALUES (810001, 'ANT', 'Antigua');
INSERT INTO infraestructura.edificio (id_edificio, id_sucursal, codigo, nombre) VALUES (810001, 810001, 'ANT', 'Antiguo');
INSERT INTO infraestructura.espacio (id_espacio, id_edificio, tipo, tipo_aula, nombre) VALUES (810001, 810001, 'AULA', 'TEORIA', 'Aula');

-- 5000 clases de hora y media, una abierta y una con un motivo que ya no existe.
ALTER TABLE servicios_educativos.clase_por_hora DROP CONSTRAINT clase_por_hora_motivo_check;
INSERT INTO servicios_educativos.clase_por_hora
  (id_clase, id_aula, id_estudiante, id_tutor, id_materia_tree, hora_llegada, hora_salida, motivo, estado_operativo)
SELECT 810000 + n, 810001, 810001 + n % 40, 810001, (SELECT min(id_tree) FROM servicios_educativos.materia_tree),
       timestamp '2026-06-01 19:00' + n * interval '1 minute',
       (timestamp '2026-06-01 20:30' + n * interval '1 minute')::timestamptz,
       CASE WHEN n = 7 THEN 'Repaso' ELSE 'EXAMEN' END, 'CERRADA'
  FROM generate_series(1, 5000) n;
UPDATE servicios_educativos.clase_por_hora SET hora_salida = NULL, estado_operativo = 'ABIERTA' WHERE id_clase = 810009;

-- Una clase dictada en un espacio que no es aula.
INSERT INTO infraestructura.espacio (id_espacio, id_edificio, tipo, categoria_sala, nombre) VALUES (810002, 810001, 'SALA', 'OFICINA', 'Oficina');
UPDATE servicios_educativos.clase_por_hora SET id_aula = 810002 WHERE id_clase = 810020;

-- Una clase anotada dos veces, sin cobrar.
INSERT INTO servicios_educativos.clase_por_hora (id_clase, id_aula, id_estudiante, id_tutor, id_materia_tree, hora_llegada, hora_salida, motivo, estado_operativo)
SELECT 819000 + n, id_aula, id_estudiante, id_tutor, id_materia_tree, timestamp '2025-01-10 10:00', timestamp '2025-01-10 11:30', motivo, 'CERRADA'
  FROM servicios_educativos.clase_por_hora, generate_series(0, 1) n WHERE id_clase = 810002;

-- Una venta por clase; la clase 810001 se cobró dos veces y la venta 815002 se revirtió a medias.
INSERT INTO contabilidad.transaccion (id_transaccion, tipo_transaccion, sub_tipo_transaccion, fecha_transaccion, id_clase_por_hora, id_cliente)
SELECT 810000 + n, 'VENTA', 'VENTA_CLASE_PASADA', date '2026-06-05', 810000 + CASE WHEN n > 5000 THEN n - 5000 ELSE n END, 810002
  FROM generate_series(1, 5002) n;
INSERT INTO contabilidad.transaccion_venta (id_transaccion, fecha_venta, id_clase_por_hora, id_cliente, cantidad_total, monto_subtotal, monto_total, monto_efectivo, estado_registro)
SELECT t.id_transaccion, t.fecha_transaccion, t.id_clase_por_hora, t.id_cliente, 1.5, 49.995, 49.995, 49.995,
       CASE WHEN t.id_transaccion = 810003 THEN NULL ELSE 'Activo' END
  FROM contabilidad.transaccion t WHERE t.id_transaccion > 810000;
INSERT INTO contabilidad.transaccion_detalle_venta (id_transaccion, id_clase_por_hora, descripcion, cantidad, precio_unitario, monto_subtotal, monto_total)
SELECT id_transaccion, id_clase_por_hora, 'Clase', 1.5, 33.33, 49.995, 49.995 FROM contabilidad.transaccion_venta WHERE id_transaccion > 810000;
INSERT INTO contabilidad.transaccion (id_transaccion, tipo_transaccion, sub_tipo_transaccion, fecha_transaccion, id_transaccion_revertida, motivo_reversion, fecha_reversion)
VALUES (816000, 'VENTA', 'REVERSO', '2026-06-06', 815002, 'Prueba', now());
INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber)
SELECT t.id_transaccion, c.id_cuenta,
       CASE WHEN (c.codigo LIKE '1%') <> (t.id_transaccion = 816000) THEN 50 ELSE 0 END,
       CASE WHEN (c.codigo LIKE '1%') <> (t.id_transaccion = 816000) THEN 0 ELSE 50 END
  FROM contabilidad.transaccion t CROSS JOIN contabilidad.cuenta c
 WHERE t.id_transaccion > 810000 AND c.codigo IN ('1.1.01.001', '4.1.01.001');

-- Junio cerrado y, encima, un periodo abierto que se solapa con él.
INSERT INTO contabilidad.periodo_contable (id_periodo, codigo, anio, mes, fecha_inicio, fecha_fin, estado, fecha_cierre, id_usuario_cierre)
VALUES (810001, 'SOLAPADO', 2025, 6, '2026-06-01', '2026-06-30', 'ABIERTO', NULL, NULL), (810002, '2026-06', 2026, 6, '2026-06-01', '2026-06-30', 'CERRADO', now(), 810001);

-- Producto vendido de más, lote sin costo, lote inactivo, espacio inexistente y sentido desconocido.
INSERT INTO inventario.bien (id_bien, sku, nombre, tipo, controla_inventario_loteable, es_producto_tienda, costo_referencia, precio_referencia, metodo_valuacion)
VALUES (810001, 'ANT-1', 'Negativo', 'MERCADERIA', true, true, 5, 12, NULL), (810002, 'ANT-2', 'Sin costo', 'MERCADERIA', true, true, 0.3333, 12, 'PROM'),
       (810003, 'ANT-3', 'Sin referencia', 'MERCADERIA', true, true, NULL, NULL, 'PEPS');
INSERT INTO inventario.bien_lote (id_lote, id_bien, lote_codigo, fecha_compra, cantidad_compra, costo_compra_unitario, estado_registro)
VALUES (810001, 810001, 'A', '2026-05-01', 2, 5.5555, 'Activo'), (810002, 810002, 'B', '2026-05-01', 3, NULL, 'Activo'),
       (810003, 810002, 'C', '2026-05-01', 4, 9, 'Inactivo'), (810004, 810003, 'D', '2026-05-01', 1, NULL, NULL);
INSERT INTO inventario.movimiento_detalle (id_movimiento, id_bien, id_lote, cantidad, costo_unitario, id_espacio_salida, id_espacio_entrada, tipo_movimiento, id_transaccion)
VALUES (810001, 810001, 810001, 5, 5.5555, NULL, NULL, 'VENTA', 810010), (810002, 810002, 810002, 1, 0.3333, NULL, NULL, 'VENTA', 810011),
       (810003, 810002, 810002, 1, NULL, 777777, NULL, NULL, NULL), (810004, 810002, NULL, 9, NULL, NULL, NULL, NULL, NULL),
       (810005, 810003, NULL, 1, NULL, 810001, 810001, 'TRASPASO', NULL);

INSERT INTO administracion.empleado_registro_pago (id_pago, fecha_pago, haber_basico_pagado, comisiones_totales_pagadas, otros_cargos_pagados, indemnizacion_total_pagada)
VALUES (810001, '2026-05-31', 2750.1, 10.555, 0, 0), (810002, '2026-05-31', -5, 'NaN', 1e18, 'Infinity'),
       (810003, '2026-05-31', 1.0 / 3, 0.1 + 0.2, 0, 0);

-- Permiso de reabrir dado directamente a una persona que no es de dirección.
INSERT INTO persona.persona_usuario (id_persona, nombre_usuario, contrasena_hash, es_super_usuario) VALUES (810050, 'antiguo', 'x', false);
INSERT INTO seguridad.usuario_permiso (id_persona, id_permiso, permitido)
SELECT 810050, id_permiso, true FROM seguridad.permiso WHERE codigo = 'CONTABILIDAD.PERIODO.REABRIR';

-- Los primeros códigos que buscan las cuentas de tienda ya están ocupados.
INSERT INTO contabilidad.grupo_cuenta (codigo, nombre, tipo, sub_tipo, sub_grupo)
SELECT c, 'Ocupado ' || c, 'RESULTADOS', CASE WHEN c LIKE '4%' THEN 'INGRESO' ELSE 'GASTO' END, 'ORDINARIO'
  FROM unnest(ARRAY['4.1.07', '4.1.08', '4.1.09', '4.1.17', '5.16', '5.17', '5.18', '5.19']) c;

GRANT SELECT ON contabilidad.v_pendientes_pago_tutor TO PUBLIC;
SET session_replication_role = origin;
