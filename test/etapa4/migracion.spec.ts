import { spawn, spawnSync } from 'child_process';
import path from 'path';
import { Client } from 'pg';
import { descuadres } from '../etapa1/cuadre';
import { crearEntorno, Entorno } from '../etapa1/entorno';
import { migrarHastaAntesDe } from '../etapa2/migraciones-anteriores';
import { assertDisposableDatabase } from '../support/disposable-database';

jest.setTimeout(300000);

const cita = (id: number, dia: string, estado: string, resto = '') => `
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
const [CAJA, INGRESO, DEBE, PREPAGO] = ['1.1.01.001', '4.1.01.001', '1.1.02.01.E990003', '2.1.06.E990003'];

/** Deudas, cobros, un prepago y clases del calendario, como los dejaba la versión anterior. */
const DATOS = `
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

describe('Sobre una base con cobros y clases anteriores', () => {
  let e: Entorno;
  beforeAll(async () => {
    e = await crearEntorno('cobros_anterior', {
      preparar: async (cliente) => {
        await migrarHastaAntesDe(cliente, '070');
        await cliente.query(DATOS);
      },
    });
  });
  afterAll(() => e?.cerrar());

  it('las deudas y el prepago que ya había quedan en su auxiliar, iguales al mayor', async () => {
    expect(await descuadres(e)).toEqual({});
    const partidas = await e.sql(
      `SELECT fecha::text, importe::text, saldo::text FROM contabilidad.partida_abierta WHERE id_estudiante = 990003 ORDER BY fecha`,
    );
    // Lo pagado canceló lo más antiguo; lo revertido no debe nada.
    expect(partidas).toEqual([
      { fecha: '2026-05-04', importe: '100.00', saldo: '0.00' },
      { fecha: '2026-05-05', importe: '70.50', saldo: '50.50' },
      { fecha: '2026-05-11', importe: '30.00', saldo: '0.00' },
    ]);
    const [{ importe }] = await e.sql(
      `SELECT importe::text FROM contabilidad.prepago_sin_horas WHERE id_estudiante = 990003`,
    );
    expect(importe).toBe('120.00');
    expect(await e.ok('get', 'contabilidad/deudas/990003')).toMatchObject({ saldo: '50.50' });
  });

  it('cada asiento recibe su número en orden de fecha', async () => {
    const numeros = await e.sql(
      `SELECT numero FROM contabilidad.asiento_numero WHERE id_transaccion BETWEEN 990001 AND 990007 ORDER BY id_transaccion`,
    );
    const orden = numeros.map(({ numero }) => Number(numero.slice(-4)));
    expect(orden).toEqual(orden.map((_, i) => orden[0] + i));
  });

  it('el cargo que nadie cobraba llega a la bandeja; lo cerrado sin comprobar vuelve al tutor', async () => {
    const declaraciones = await e.sql(
      `SELECT d.id_cita::int, d.origen, d.estado, a.debe::text FROM contabilidad.declaracion_cobro d
         JOIN contabilidad.declaracion_alumno a USING (id_declaracion, version) ORDER BY 1`,
    );
    expect(declaraciones).toEqual([
      { id_cita: 9902, origen: 'FALTA', estado: 'POR_CONFIRMAR', debe: '52.50' },
      { id_cita: 9903, origen: 'CANCELACION_TARDIA', estado: 'POR_CONFIRMAR', debe: '52.50' },
    ]);
    const estados = await e.sql(`SELECT id_cita::int, estado FROM servicios_educativos.cita ORDER BY 1`);
    expect(estados.map((fila) => fila.estado)).toEqual(['OBSERVADA', 'NO_ASISTIO', 'CANCELADA', 'PROGRAMADA']);
  });

  it('una liquidación anulada suelta sus clases; la anterior aprobada las conserva y se puede anular', async () => {
    const pendientes = () =>
      e.sql(`SELECT id_clase::int FROM contabilidad.v_pendientes_pago_tutor WHERE id_cita IS NULL`);
    expect(await pendientes()).toEqual([{ id_clase: 9902 }]);
    await e.ok(
      'post',
      'contabilidad/liquidaciones/9901/anular',
      { motivo: 'Se rehace' },
      { clave: 'anular-anterior-1' },
    );
    expect(await pendientes()).toHaveLength(2);
    const cuerpo = { id_tutor: '9901', desde: '2026-05-01', hasta: '2026-05-31' };
    expect(await e.ok('post', 'contabilidad/liquidaciones/previa', cuerpo)).toMatchObject({
      ...{ subtotal: '0.00', clases_sin_calendario: 2 },
    });
    const todas = await e.ok('post', 'contabilidad/liquidaciones/previa', { ...cuerpo, incluir_sin_calendario: true });
    expect(todas).toMatchObject({ subtotal: '135.00' });
  });

  it('un descuento que ya había lo autorizó administración: no vuelve a esperar permiso', async () => {
    const [previo] = await e.sql(
      `SELECT descuento_monto::text AS monto, descuento_por_autorizar::text AS pendiente, descuento_autorizado::text AS autorizado,
              descuento_resuelto_por::int AS por FROM servicios_educativos.cita_estudiante WHERE id_cita = 9904`,
    );
    expect(previo).toEqual({ monto: '60.00', pendiente: '0.00', autorizado: '60.00', por: 990001 });
  });

  it('volver a aplicar los archivos no cambia nada', async () => {
    const foto = () =>
      e.sql(`SELECT (SELECT json_agg(p ORDER BY id_partida) FROM contabilidad.partida_abierta p) AS partidas,
                    (SELECT json_agg(d ORDER BY id_declaracion) FROM contabilidad.declaracion_cobro d) AS declaraciones,
                    (SELECT json_agg(n ORDER BY id_transaccion) FROM contabilidad.asiento_numero n) AS numeros,
                    (SELECT json_agg(c ORDER BY codigo) FROM contabilidad.configuracion_cuenta_operativa c) AS cuentas`);
    const antes = await foto();
    await e.sql(`DELETE FROM infraestructura.schema_migrations WHERE filename >= '070'`);
    const { status, stdout, stderr } = spawnSync('node', ['scripts/migrate-prod.js'], {
      ...{ cwd: path.resolve(__dirname, '../..'), env: process.env, encoding: 'utf8' },
    });
    expect([status, status ? `${stdout}${stderr}`.slice(-600) : '']).toEqual([0, '']);
    expect(await foto()).toEqual(antes);
    expect(await descuadres(e)).toEqual({});
  });
});

describe('Con gente trabajando', () => {
  const base = `cpa_desechable_cobros_en_marcha_${process.pid}`;
  const conectar = async (database: string) => {
    const cliente = new Client({ database });
    await cliente.connect();
    return cliente;
  };
  const administrar = async (sql: string) => {
    const cliente = await conectar(process.env.PGDATABASE_ADMIN || 'postgres');
    await cliente.query(sql).finally(() => cliente.end());
  };
  beforeAll(async () => {
    assertDisposableDatabase({ ...process.env, PGDATABASE: base });
    await administrar(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
    await administrar(`CREATE DATABASE ${base}`);
  });
  afterAll(() => administrar(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`));

  it('migra sin interbloqueos ni operaciones fallidas', async () => {
    const preparar = await conectar(base);
    await migrarHastaAntesDe(preparar, '070');
    await preparar.query(DATOS);
    await preparar.end();

    const TURNO = `SELECT servicios_educativos.fn_agenda_turno()`;
    const pasos = [
      // Como la agenda: el turno, y con él la cita y sus alumnos.
      [
        TURNO,
        `UPDATE servicios_educativos.cita SET motivo = motivo WHERE id_cita = 9904`,
        `UPDATE persona.persona_tutor SET id_persona = id_persona`,
      ],
      // Un asiento, en una sola transacción.
      [
        `INSERT INTO contabilidad.transaccion (tipo_transaccion, fecha_transaccion, glosa) VALUES ('GENERAL', '2026-05-20', 'En marcha')`,
        `INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber)
         SELECT currval(pg_get_serial_sequence('contabilidad.transaccion', 'id_transaccion')), id_cuenta,
                CASE codigo WHEN '${DEBE}' THEN 10 ELSE 0 END, CASE codigo WHEN '${INGRESO}' THEN 10 ELSE 0 END
           FROM contabilidad.cuenta WHERE codigo IN ('${DEBE}', '${INGRESO}')`,
      ],
    ];
    let trabajando = true;
    let hechas = 0;
    const errores: string[] = [];
    const trabajar = async (turno: number) => {
      const cliente = await conectar(base);
      while (trabajando) {
        try {
          await cliente.query('BEGIN');
          for (const paso of pasos[turno % pasos.length]) {
            await cliente.query(paso);
            await new Promise((seguir) => setTimeout(seguir, 10));
          }
          await cliente.query('COMMIT');
          hechas += 1;
        } catch (error) {
          errores.push((error as Error).message);
          await cliente.query('ROLLBACK');
        }
        await new Promise((seguir) => setTimeout(seguir, 20 + Math.random() * 120));
      }
      await cliente.end();
    };
    // Una sola persona por forma de trabajar: entre ellas no se cruzan, solo con la migración.
    const personas = [0, 1, 1, 1].map(trabajar);
    const proceso = spawn('node', ['scripts/migrate-prod.js'], {
      cwd: path.resolve(__dirname, '../..'),
      env: { ...process.env, PGDATABASE: base },
    });
    let salida = '';
    proceso.stdout.on('data', (texto) => (salida += texto));
    proceso.stderr.on('data', (texto) => (salida += texto));
    const codigo = await new Promise((resolver) => proceso.on('close', resolver));
    trabajando = false;
    await Promise.all(personas);
    expect([codigo, codigo ? salida : '']).toEqual([0, '']);
    expect(errores).toEqual([]);
    expect(hechas).toBeGreaterThan(0);
    // Los asientos que entraron a mitad de camino también quedaron en el auxiliar.
    const final = await conectar(base);
    const { rows } = await final.query(
      `SELECT codigo, mayor, auxiliar FROM contabilidad.v_cuadre_auxiliares WHERE diferencia <> 0 AND entidad_tipo <> 'SIN_TITULAR'`,
    );
    await final.end();
    expect(rows).toEqual([]);
  });
});
