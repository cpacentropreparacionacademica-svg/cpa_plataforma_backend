import { spawnSync } from 'child_process';
import path from 'path';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { migrarHastaAntesDe } from '../etapa2/migraciones-anteriores';

jest.setTimeout(240000);

/** Una serie, una tarifa, un aviso y una sesión de antes de 110. */
const DATOS = `
  INSERT INTO persona.persona (id_persona, nombres) VALUES (990001, 'Tutor A'), (990003, 'Alumno A');
  INSERT INTO persona.persona_usuario (id_persona, nombre_usuario, contrasena_hash) VALUES (990001, 'tutor-a', 'x');
  INSERT INTO persona.persona_tutor (id_tutor, id_persona, pago_por_hora, nivel_experiencia, tipo_estudiante_especialidad)
    VALUES (9901, 990001, 25, 'SENIOR', 'UNIVERSITARIO');
  INSERT INTO persona.persona_estudiante (id_persona, tipo, carrera, anio_ingreso) VALUES (990003, 'UNIVERSITARIO', 'Derecho', 2025);
  INSERT INTO infraestructura.sucursal (id_sucursal, codigo, nombre) VALUES (9901, 'MIG-1', 'Centro');
  INSERT INTO infraestructura.edificio (id_edificio, id_sucursal, codigo, nombre) VALUES (9901, 9901, 'MIG-1', 'Uno');
  INSERT INTO infraestructura.espacio (id_espacio, id_edificio, tipo, tipo_aula, nombre) VALUES (9901, 9901, 'AULA', 'TEORIA', 'Aula 1');
  INSERT INTO servicios_educativos.cita_serie (id_serie, dias, hasta, id_usuario_creador) VALUES (9901, '{1,3}', '2030-05-08', 990001);
  INSERT INTO servicios_educativos.cita (id_cita, id_serie, id_tutor, id_aula, id_materia_tree, motivo, inicio, fin, tarifa_tutor_hora)
  SELECT 9900 + n, 9901, 9901, 9901, (SELECT min(id_tree) FROM servicios_educativos.materia_tree), 'APOYO',
         '2030-05-04 15:00'::timestamp + n * interval '2 days', '2030-05-04 16:30'::timestamp + n * interval '2 days', 25
    FROM generate_series(1, 2) n;
  INSERT INTO servicios_educativos.aviso (id_persona, tipo, titulo, texto, enlace, creado, vence)
    VALUES (990001, 'CLASE_PRONTO', 'Clase a las 15:00', 'Física', '/calendario?cita=9901', now(), now() + interval '1 day');
  INSERT INTO seguridad.sesion (id_persona, tipo_login, esta_activa) VALUES (990001, 'PASSWORD', true)`;

const LEER = `SELECT 'cita' AS t, to_jsonb(x) - 'nota' AS fila FROM servicios_educativos.cita x
  UNION ALL SELECT 'serie', to_jsonb(x) - 'cada_semanas' - 'termina_tras' FROM servicios_educativos.cita_serie x
  UNION ALL SELECT 'aviso', to_jsonb(x) FROM servicios_educativos.aviso x
  UNION ALL SELECT 'sesion', to_jsonb(x) FROM seguridad.sesion x
  UNION ALL SELECT 'ocupa', to_jsonb(x) FROM servicios_educativos.agenda_ocupacion x
  ORDER BY 1, 2`;
/** Todo lo que define la base, para comparar dos llegadas. */
const FORMA = `SELECT format('%s.%s %s %s %s', table_schema, table_name, column_name, data_type, column_default) AS que
    FROM information_schema.columns WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
  UNION ALL SELECT conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid <> 0
  UNION ALL SELECT tgrelid::regclass || ' ' || pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal
  UNION ALL SELECT indexdef FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog', 'pg_toast') ORDER BY 1`;

describe('Migraciones 110 a 113', () => {
  let e: Entorno;
  let antes: Fila[];
  beforeAll(async () => {
    e = await crearEntorno('clase_completa_anterior', {
      permisosReales: true,
      preparar: async (cliente) => {
        await migrarHastaAntesDe(cliente, '110');
        await cliente.query(DATOS);
        await cliente.query(`SET TIME ZONE 'America/La_Paz'`);
        antes = JSON.parse(JSON.stringify((await cliente.query(LEER)).rows));
      },
    });
  });
  afterAll(() => e?.cerrar());

  it('conservan todo lo que había, y las series siguen siendo semanales y con su fecha', async () => {
    expect(antes.length).toBeGreaterThan(5);
    expect(JSON.parse(JSON.stringify(await e.sql(LEER)))).toEqual(antes);
    expect(await e.sql(`SELECT cada_semanas, termina_tras FROM servicios_educativos.cita_serie`)).toEqual([
      { cada_semanas: 1, termina_tras: null },
    ]);
  });

  it('la segunda pasada no ejecuta nada, y volver a correrlas no cambia la base', async () => {
    const migrar = () =>
      spawnSync('node', ['scripts/migrate-prod.js'], {
        ...{ cwd: path.resolve(__dirname, '../..'), env: process.env, encoding: 'utf8' as const },
      });
    const forma = await e.sql(FORMA);
    const segunda = migrar();
    expect([segunda.status, /^RUN/m.test(segunda.stdout)]).toEqual([0, false]);
    await e.sql(`DELETE FROM infraestructura.schema_migrations WHERE filename ~ '^11[0-3]_'`);
    const otra = migrar();
    expect([otra.status, otra.stdout.match(/^RUN/gm)?.length]).toEqual([0, 3]);
    expect(await e.sql(FORMA)).toEqual(forma);
  });

  it('la base no acepta una nota vacía ni una repetición imposible', async () => {
    const falla = (sql: string, regla: RegExp) => expect(e.sql(sql)).rejects.toThrow(regla);
    await falla(`UPDATE servicios_educativos.cita SET nota = ' '`, /ck_cita_nota/);
    await falla(`UPDATE servicios_educativos.cita_serie SET cada_semanas = 9`, /ck_cita_serie_repeticion/);
    await falla(`UPDATE servicios_educativos.cita_serie SET termina_tras = 0`, /ck_cita_serie_repeticion/);
  });
});
