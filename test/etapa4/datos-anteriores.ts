export const cita = (id: number, dia: string, estado: string, resto = '') => `
  INSERT INTO servicios_educativos.cita (id_cita, numero, id_tutor, id_aula, id_materia_tree, motivo, inicio, fin, tarifa_tutor_hora, estado, cerrada_por, pago_tutor_cargo, cancelacion_fuera_de_plazo, cancelacion_motivo)
  VALUES (${id}, 'CL-2026-${id}', 9901, 9901, (SELECT min(id_tree) FROM servicios_educativos.materia_tree), 'APOYO', '${dia} 15:00', '${dia} 16:30', 45, '${estado}', 990001, ${resto || 'NULL, false, NULL'});
  INSERT INTO servicios_educativos.cita_estudiante (id_cita, id_estudiante, precio_hora, precio, precio_si_falta, cargo, estado)
  VALUES (${id}, 990003, 70, 105, 52.50, ${resto ? '52.50' : 'NULL'}, ${resto ? "'FALTO'" : "'ASISTIO'"});`;
const asiento = (id: number, dia: string, lineas: Array<[string, number, number]>, revierte = 'NULL') => `
  INSERT INTO contabilidad.transaccion (id_transaccion, tipo_transaccion, fecha_transaccion, glosa, id_transaccion_revertida, motivo_reversion, fecha_reversion)
  VALUES (${id}, 'GENERAL', '${dia}', 'Anterior', ${revierte}, 'Error', now());
  INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber)
  SELECT ${id}, c.id_cuenta, v.debe, v.haber FROM (VALUES ${lineas.map(([c, d, h]) => `('${c}', ${d}, ${h})`).join(', ')}) AS v(codigo, debe, haber)
    JOIN contabilidad.cuenta c USING (codigo);`;
export const [CAJA, INGRESO, DEBE, PREPAGO] = ['1.1.01.001', '4.1.01.001', '1.1.02.01.E990003', '2.1.06.E990003'];

/** Deudas, cobros, un prepago y clases del calendario, como los dejaba la versión anterior. */
export const DATOS = `
  INSERT INTO persona.persona (id_persona, nombres) VALUES (990001, 'Tutor A'), (990003, 'Alumno A');
  INSERT INTO persona.persona_tutor (id_tutor, id_persona, pago_por_hora, nivel_experiencia, tipo_estudiante_especialidad)
    VALUES (9901, 990001, 45, 'SENIOR', 'UNIVERSITARIO');
  INSERT INTO persona.persona_estudiante (id_persona, tipo, carrera, anio_ingreso) VALUES (990003, 'UNIVERSITARIO', 'Derecho', 2025);
  INSERT INTO infraestructura.sucursal (id_sucursal, codigo, nombre) VALUES (9901, 'MIG-1', 'Centro');
  INSERT INTO infraestructura.edificio (id_edificio, id_sucursal, codigo, nombre) VALUES (9901, 9901, 'MIG-1', 'Uno');
  INSERT INTO infraestructura.espacio (id_espacio, id_edificio, tipo, tipo_aula, nombre) VALUES (9901, 9901, 'AULA', 'TEORIA', 'Aula 1');
  INSERT INTO contabilidad.cuenta (codigo, nombre_cuenta, id_grupo_cuenta)
    SELECT v.codigo, 'Alumno A', g.id_grupo_cuenta FROM (VALUES ('${DEBE}', '1.1.02.01'), ('${PREPAGO}', '2.1.06')) AS v(codigo, grupo)
      JOIN contabilidad.grupo_cuenta g ON g.codigo = v.grupo;
  INSERT INTO contabilidad.cuenta_asignacion (entidad_tipo, id_persona_estudiante, id_cuenta)
    SELECT v.tipo, 990003, c.id_cuenta FROM (VALUES ('ESTUDIANTE_CXC', '${DEBE}'), ('ESTUDIANTE_PAQUETE_DIFERIDO', '${PREPAGO}')) AS v(tipo, codigo)
      JOIN contabilidad.cuenta c USING (codigo);
  ${asiento(990001, '2026-05-04', [
    [DEBE, 100, 0],
    [INGRESO, 0, 100],
  ])}
  ${asiento(990002, '2026-05-05', [
    [DEBE, 70.5, 0],
    [INGRESO, 0, 70.5],
  ])}
  ${asiento(990003, '2026-05-10', [
    [CAJA, 120, 0],
    [DEBE, 0, 120],
  ])}
  ${asiento(990004, '2026-05-11', [
    [DEBE, 30, 0],
    [INGRESO, 0, 30],
  ])}
  ${asiento(
    990005,
    '2026-05-12',
    [
      [DEBE, 0, 30],
      [INGRESO, 30, 0],
    ],
    '990004',
  )}
  ${asiento(990006, '2026-05-13', [
    [CAJA, 200, 0],
    [PREPAGO, 0, 200],
  ])}
  ${asiento(990007, '2026-05-14', [
    [PREPAGO, 80, 0],
    [INGRESO, 0, 80],
  ])}
  INSERT INTO servicios_educativos.clase_por_hora
    (id_clase, id_aula, id_estudiante, id_tutor, id_materia_tree, motivo, hora_llegada, hora_salida, estado_operativo)
  SELECT v.id, 9901, 990003, 9901, (SELECT min(id_tree) FROM servicios_educativos.materia_tree), 'APOYO', v.dia + time '15:00', v.dia + time '16:30', 'CERRADA'
    FROM (VALUES (9901, date '2026-05-04'), (9902, date '2026-05-05')) AS v(id, dia);
  INSERT INTO contabilidad.pago_tutor (id_pago_tutor, id_tutor, periodo_inicio, periodo_fin, estado_pago, subtotal, total)
    VALUES (9901, 9901, '2026-05-01', '2026-05-04', 'BORRADOR', 67.5, 67.5), (9902, 9901, '2026-05-05', '2026-05-05', 'BORRADOR', 67.5, 67.5);
  INSERT INTO contabilidad.pago_tutor_detalle (id_pago_tutor, id_clase, horas_pasadas, tarifa_hora_aplicada) VALUES (9901, 9901, 1.5, 45), (9902, 9902, 1.5, 45);
  UPDATE contabilidad.pago_tutor SET estado_pago = 'APROBADO' WHERE id_pago_tutor = 9901;
  UPDATE contabilidad.pago_tutor SET estado_pago = 'ANULADO' WHERE id_pago_tutor = 9902;
  -- Estados a los que solo se llega paso a paso: se copian como están, igual que en un respaldo.
  SET session_replication_role = replica;
  INSERT INTO servicios_educativos.clase_por_hora
    (id_clase, id_aula, id_estudiante, id_tutor, id_materia_tree, motivo, hora_llegada, hora_salida, estado_operativo)
    VALUES (9910, 9901, 990003, 9901, (SELECT min(id_tree) FROM servicios_educativos.materia_tree), 'APOYO', '2026-06-01 15:00', '2026-06-01 16:30', 'CERRADA');
  ${cita(9901, '2026-06-01', 'POR_CONFIRMAR')
    .replace('estado, cerrada_por', 'id_clase, estado, cerrada_por')
    .replace(`'POR_CONFIRMAR', 990001`, `9910, 'POR_CONFIRMAR', 990001`)}
  ${cita(9902, '2026-06-02', 'NO_ASISTIO', '33.75, false, NULL')}
  ${cita(9903, '2026-06-03', 'CANCELADA', "33.75, true, 'AVISO_ALUMNO'")}
  ${cita(9904, '2026-06-04', 'PROGRAMADA').replace('ASISTIO', 'PROGRAMADO')}
  UPDATE servicios_educativos.cita_estudiante
     SET descuento_monto = 60, descuento_motivo = 'Beca', descuento_por = 990001 WHERE id_cita = 9904;
  SET session_replication_role = origin;`;
