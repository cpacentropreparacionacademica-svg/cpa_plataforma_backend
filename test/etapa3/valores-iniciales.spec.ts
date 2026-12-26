import { spawnSync } from 'child_process';
import path from 'path';
import { Client } from 'pg';
import { migrarHastaAntesDe } from '../etapa2/migraciones-anteriores';
import { assertDisposableDatabase } from '../support/disposable-database';

jest.setTimeout(240000);

/** Con qué tarifa y qué pago se empieza, según lo que ya hubiera en la base. */
describe('Valores con los que se empieza', () => {
  const base = `cpa_desechable_valores_${process.pid}`;
  let cliente: Client;
  const administrar = async (sql: string) => {
    const admin = new Client({ database: process.env.PGDATABASE_ADMIN || 'postgres' });
    await admin.connect();
    await admin.query(sql).finally(() => admin.end());
  };
  beforeEach(async () => {
    assertDisposableDatabase({ ...process.env, PGDATABASE: base });
    await administrar(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
    await administrar(`CREATE DATABASE ${base}`);
    cliente = new Client({ database: base });
    await cliente.connect();
  });
  afterEach(async () => {
    await cliente.end();
    await administrar(`DROP DATABASE IF EXISTS ${base} WITH (FORCE)`);
  });

  const migrar = () => {
    const { status, stdout, stderr } = spawnSync('node', ['scripts/migrate-prod.js'], {
      cwd: path.resolve(__dirname, '../..'),
      env: { ...process.env, PGDATABASE: base },
      encoding: 'utf8',
    });
    expect({ status, stderr }).toMatchObject({ status: 0 });
    return `${stdout}${stderr}`;
  };
  const desde = async (sql: string) => {
    await migrarHastaAntesDe(cliente, '065');
    await cliente.query(sql);
    return migrar();
  };
  const leer = async (sql: string) => (await cliente.query({ text: sql, rowMode: 'array' })).rows;
  const generales = () =>
    leer(`SELECT precio_hora, vigente_desde::text, estado_registro FROM servicios_educativos.tarifa_clase
           WHERE num_nonnulls(id_materia_tree, id_tutor, id_estudiante) = 0 ORDER BY id_tarifa_clase`);

  it('instalación nueva: hay tarifa y pago para cualquier fecha, y repetir no agrega nada', async () => {
    migrar();
    migrar();
    expect(await generales()).toEqual([['40.00', '2000-01-01', 'Activo']]);
    expect(await leer(`SELECT pago_hora, vigente_desde::text FROM servicios_educativos.pago_tutor_general`)).toEqual([
      ['25.00', '2000-01-01'],
    ]);
  });

  it('con una tarifa general ya puesta no agrega otra, y nadie cambia de pago', async () => {
    const salida = await desde(
      `INSERT INTO servicios_educativos.tarifa_clase (precio_hora, vigente_desde) VALUES (55, '2027-03-01');
       INSERT INTO persona.persona (id_persona, nombres) VALUES (990001, 'Uno'), (990002, 'Dos');
       INSERT INTO persona.persona_tutor (id_tutor, id_persona, pago_por_hora, nivel_experiencia, tipo_estudiante_especialidad)
         VALUES (9901, 990001, 45, 'SENIOR', 'UNIVERSITARIO'), (9902, 990002, 0, 'SENIOR', 'UNIVERSITARIO')`,
    );
    expect(await generales()).toEqual([['55.00', '2027-03-01', 'Activo']]);
    expect(salida).toMatch(/pago por hora en cero.*9902/);
    expect(
      await leer(`SELECT p.pago_hora, p.origen FROM unnest(ARRAY[9901, 9902]) WITH ORDINALITY t(id, n)
        CROSS JOIN LATERAL servicios_educativos.fn_pago_hora_tutor(t.id, '2020-01-01') p ORDER BY t.n`),
    ).toEqual([
      ['45.00', 'PROPIO'],
      ['0.00', 'PROPIO'],
    ]);
  });

  it('una general dada de baja no cuenta, y una de materia tampoco', async () => {
    await desde(
      `INSERT INTO servicios_educativos.tarifa_clase (precio_hora, vigente_desde, estado_registro) VALUES (55, '2020-01-01', 'Inactivo');
       INSERT INTO servicios_educativos.tarifa_clase (precio_hora, vigente_desde, id_materia_tree)
         SELECT 80, '2020-01-01', min(id_tree) FROM servicios_educativos.materia_tree`,
    );
    expect(await generales()).toEqual([
      ['55.00', '2020-01-01', 'Inactivo'],
      ['40.00', '2000-01-01', 'Activo'],
    ]);
  });
});
