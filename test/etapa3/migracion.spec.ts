import { spawn } from 'child_process';
import path from 'path';
import { Client } from 'pg';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { migrarHastaAntesDe } from '../etapa2/migraciones-anteriores';
import { assertDisposableDatabase } from '../support/disposable-database';

jest.setTimeout(240000);

/** Dos tutores, dos aulas, un curso y clases que ya chocaban antes de existir la agenda. */
const DATOS = `
  INSERT INTO persona.persona (id_persona, nombres) VALUES (990001, 'Tutor A'), (990002, 'Tutor B'), (990003, 'Alumno A'), (990004, 'Alumno B');
  INSERT INTO persona.persona_tutor (id_tutor, id_persona, pago_por_hora, nivel_experiencia, tipo_estudiante_especialidad)
    VALUES (9901, 990001, 45, 'SENIOR', 'UNIVERSITARIO'), (9902, 990002, 45, 'SENIOR', 'UNIVERSITARIO');
  INSERT INTO persona.persona_estudiante (id_persona, tipo, carrera, anio_ingreso)
    VALUES (990003, 'UNIVERSITARIO', 'Derecho', 2025), (990004, 'UNIVERSITARIO', 'Derecho', 2025);
  INSERT INTO infraestructura.sucursal (id_sucursal, codigo, nombre) VALUES (9901, 'MIG-1', 'Centro');
  INSERT INTO infraestructura.edificio (id_edificio, id_sucursal, codigo, nombre) VALUES (9901, 9901, 'MIG-1', 'Uno');
  INSERT INTO infraestructura.espacio (id_espacio, id_edificio, tipo, tipo_aula, nombre)
    VALUES (9901, 9901, 'AULA', 'TEORIA', 'Aula 1'), (9902, 9901, 'AULA', 'TEORIA', 'Aula 2');
  INSERT INTO servicios_educativos.producto_educativo (id_producto_educativo, nombre, tipo_producto) VALUES (9901, 'Curso', 'CURSO');
  INSERT INTO servicios_educativos.curso_version (id_curso_version, id_producto_educativo, nombre_version) VALUES (9901, 9901, 'A');
  INSERT INTO servicios_educativos.clase_curso
    (id_clase_curso, id_curso_version, id_tutor, id_aula, fecha, hora_inicio_real, hora_fin_real, estado) VALUES
    (9901, 9901, 9901, 9901, '2030-05-06', '08:00', '10:00', 'Programada'),
    (9902, 9901, 9901, 9902, '2030-05-06', '09:00', '11:00', 'Programada'),
    (9903, 9901, 9902, 9901, '2030-05-06', '10:00', '12:00', 'Programada'),
    (9904, 9901, 9902, 9901, '2030-05-06', '10:30', '11:30', 'Cancelada');
  INSERT INTO servicios_educativos.clase_por_hora
    (id_clase, id_aula, id_estudiante, id_tutor, id_materia_tree, motivo, hora_llegada, hora_salida, estado_operativo)
  SELECT v.id, v.aula, v.alumno, v.tutor, (SELECT min(id_tree) FROM servicios_educativos.materia_tree), 'APOYO', v.desde::timestamp, v.hasta::timestamp, v.estado
    FROM (VALUES
      (9901, 9901, 990003, 9901, '2026-05-04 15:00', '2026-05-04 16:30', 'CERRADA'),
      (9902, 9901, 990004, 9901, '2026-05-04 15:00', '2026-05-04 16:30', 'CERRADA'),
      (9903, 9902, 990003, 9902, '2026-05-04 16:00', '2026-05-04 17:00', 'CERRADA'),
      (9904, 9902, 990004, 9902, '2026-05-05 16:00', NULL, 'ABIERTA')) AS v(id, aula, alumno, tutor, desde, hasta, estado);
  -- Cosas que una instalación pudo tener con los mismos nombres.
  CREATE TABLE servicios_educativos.feriado (dia date, texto text);
  INSERT INTO servicios_educativos.feriado VALUES ('2030-01-01', 'Anotación propia');
  INSERT INTO seguridad.permiso (codigo, descripcion, modulo) VALUES ('SERVICIOS_EDUCATIVOS.CITA.READ', 'Citas del consultorio', 'PROPIO');
  INSERT INTO seguridad.rol (codigo, nombre) VALUES ('PROPIO_MIG', 'Rol de la instalación');
  INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
    SELECT r.id_rol, p.id_permiso FROM seguridad.rol r, seguridad.permiso p
     WHERE r.codigo = 'PROPIO_MIG' AND p.codigo = 'SERVICIOS_EDUCATIVOS.CITA.READ'`;

const LEER = `SELECT 'curso' AS t, to_jsonb(c) - 'fecha_regla' - 'iniciada_en' AS fila FROM servicios_educativos.clase_curso c
  UNION ALL SELECT 'hora', to_jsonb(h) - 'atraso_motivo' - 'atraso_por' - 'atraso_registrado' FROM servicios_educativos.clase_por_hora h
  ORDER BY 1, 2`;

describe('Sobre una base con clases, horarios y choques anteriores', () => {
  let e: Entorno;
  let antes: Fila[];
  beforeAll(async () => {
    e = await crearEntorno('agenda_anterior', {
      permisosReales: true,
      preparar: async (cliente) => {
        await migrarHastaAntesDe(cliente, '060');
        await cliente.query(DATOS);
        // La misma zona que usa la API: la fecha se compara como texto.
        await cliente.query(`SET TIME ZONE 'America/La_Paz'`);
        antes = (await cliente.query(LEER)).rows;
      },
    });
  });
  afterAll(() => e?.cerrar());

  it('no toca lo anterior e informa cada choque una vez', async () => {
    expect(await e.sql(LEER)).toEqual(antes);
    const choques = await e.sql(
      `SELECT tipo, id_recurso::int, origen_a, id_a::int, origen_b, id_b::int FROM servicios_educativos.agenda_choque_previo ORDER BY tipo, id_a`,
    );
    // La clase de grupo (9901 y 9902 a la vez, mismo tutor y aula) no es un choque.
    expect(choques.map((c) => Object.values(c))).toEqual([
      ['ALUMNO', 990003, 'CLASE_POR_HORA', 9901, 'CLASE_POR_HORA', 9903],
      ['TUTOR', 9901, 'CURSO', 9901, 'CURSO', 9902],
    ]);
  });

  it('lo viejo se sigue dictando, pero nada nuevo se le encima', async () => {
    await e.sql(`UPDATE servicios_educativos.clase_curso SET estado = 'Dictada' WHERE id_clase_curso = 9901`);
    const insertar = (desde: string, hasta: string) =>
      e.sql(
        `INSERT INTO servicios_educativos.clase_curso (id_curso_version, id_tutor, fecha, hora_inicio_real, hora_fin_real)
         VALUES (9901, 9901, '2030-05-06', $1, $2)`,
        [desde, hasta],
      );
    await expect(insertar('09:30', '09:45')).rejects.toThrow(/ex_agenda_ocupacion/);
    await insertar('11:00', '12:00');
    // Al moverla debe caber de verdad.
    const mover = (hora: string) =>
      e.sql(`UPDATE servicios_educativos.clase_curso SET hora_inicio_real = $1 WHERE id_clase_curso = 9902`, [hora]);
    await expect(mover('09:30')).rejects.toThrow(/ex_agenda_ocupacion/);
    await mover('10:00');
  });

  it('una tabla o un permiso propios con el mismo nombre no se adoptan', async () => {
    const [{ tabla }] = await e.sql(
      `SELECT relname AS tabla FROM pg_class WHERE relname LIKE 'feriado\\_propio\\_%' AND relkind = 'r'`,
    );
    expect(await e.sql(`SELECT texto FROM servicios_educativos.${tabla}`)).toEqual([{ texto: 'Anotación propia' }]);
    const suyos = await e.sql(
      `SELECT p.codigo, p.descripcion FROM seguridad.rol r JOIN seguridad.rol_permiso USING (id_rol) JOIN seguridad.permiso p USING (id_permiso)
        WHERE r.codigo = 'PROPIO_MIG'`,
    );
    expect(suyos).toEqual([
      {
        codigo: expect.stringMatching(/^SERVICIOS_EDUCATIVOS\.CITA\.READ_PROPIO_\d+$/),
        descripcion: 'Citas del consultorio',
      },
    ]);
  });
});

describe('Con la API trabajando', () => {
  const base = `cpa_desechable_agenda_en_marcha_${process.pid}`;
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

  it('migra bajo carga sin interbloqueos ni operaciones fallidas', async () => {
    const preparar = await conectar(base);
    await migrarHastaAntesDe(preparar, '060');
    await preparar.query(DATOS);
    await preparar.end();

    // Cada persona escribe en tablas que la migración toca, en órdenes opuestos.
    const pasos = [
      `UPDATE persona.persona_tutor SET id_persona = id_persona WHERE id_tutor = 9901`,
      `UPDATE infraestructura.espacio SET nombre = nombre WHERE id_espacio = 9901`,
      `UPDATE servicios_educativos.clase_por_hora SET motivo = motivo WHERE id_clase = 9901`,
      `UPDATE servicios_educativos.clase_curso SET estado = estado WHERE id_clase_curso = 9903`,
      `INSERT INTO servicios_educativos.clase_por_hora
         (id_aula, id_estudiante, id_tutor, id_materia_tree, motivo, hora_llegada, hora_salida, estado_operativo)
       SELECT id_aula, id_estudiante, id_tutor, id_materia_tree, motivo,
              hora_llegada + txid_current() % 90000 * interval '1 day', hora_salida + txid_current() % 90000 * interval '1 day', estado_operativo
         FROM servicios_educativos.clase_por_hora WHERE id_clase = 9903`,
    ];
    let trabajando = true;
    let hechas = 0;
    const errores: string[] = [];
    const trabajar = async (turno: number) => {
      const cliente = await conectar(base);
      while (trabajando) {
        // Cada quien toca dos tablas distintas, siempre las suyas: el orden se cruza solo con la migración.
        const [una, otra] = [
          [pasos[0], pasos[2]],
          [pasos[3], pasos[1]],
          [pasos[4], pasos[3]],
        ][turno % 3];
        try {
          await cliente.query('BEGIN');
          await cliente.query(una);
          await new Promise((seguir) => setTimeout(seguir, 15));
          await cliente.query(otra);
          await cliente.query('COMMIT');
          hechas += 1;
          await new Promise((seguir) => setTimeout(seguir, 20 + Math.random() * 180));
        } catch (error) {
          errores.push((error as Error).message);
          await cliente.query('ROLLBACK');
        }
      }
      await cliente.end();
    };
    const personas = [0, 1, 2, 3, 4, 5].map(trabajar);
    const proceso = spawn('node', ['scripts/migrate-prod.js'], {
      cwd: path.resolve(__dirname, '../..'),
      env: { ...process.env, PGDATABASE: base },
    });
    let salida = '';
    proceso.stdout.on('data', (texto) => {
      salida += texto;
      // La carga acompaña a las migraciones de la agenda; las de cobros tienen la suya en la etapa 4.
      if (salida.includes('OK   064')) trabajando = false;
    });
    proceso.stderr.on('data', (texto) => (salida += texto));
    const codigo = await new Promise((resolver) => proceso.on('close', resolver));
    trabajando = false;
    await Promise.all(personas);
    expect({ codigo, salida }).toMatchObject({ codigo: 0, salida: expect.stringContaining('OK   065') });
    expect(errores).toEqual([]);
    expect(hechas).toBeGreaterThan(0);
  });
});
