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
  INSERT INTO servicios_educativos.materia_tree (nombre, tema, subtema, estado_registro) VALUES
    ('Dibujo', 'General', 'General', true), ('Dibujo', 'Lápiz', 'Sombras', true), ('Dibujo', 'Lápiz', 'Trazo', true),
    ('Dibujo', 'Tinta', 'Plumilla', false), ('Dibujo', 'Color', 'Acuarela', true), ('Dibujo', 'Color', 'General', false),
    ('Dibujo', 'General', 'Materiales', true);
  INSERT INTO servicios_educativos.tarifa_clase (id_materia_tree, precio_hora, vigente_desde)
  SELECT id_tree, 90, '2026-01-01' FROM servicios_educativos.materia_tree WHERE nombre = 'Dibujo' AND subtema = 'Sombras';
  INSERT INTO seguridad.sesion (id_persona, tipo_login, esta_activa) VALUES (990001, 'PASSWORD', true)`;

const LEER = `SELECT 'cita' AS t, to_jsonb(x) - ARRAY['nota', 'inicio_quitado', 'reabierta_motivo', 'reabierta_por', 'reabierta_en'] AS fila FROM servicios_educativos.cita x
  UNION ALL SELECT 'serie', to_jsonb(x) - 'cada_semanas' - 'termina_tras' FROM servicios_educativos.cita_serie x
  UNION ALL SELECT 'aviso', to_jsonb(x) FROM servicios_educativos.aviso x
  UNION ALL SELECT 'sesion', to_jsonb(x) FROM seguridad.sesion x
  UNION ALL SELECT 'ocupa', to_jsonb(x) FROM servicios_educativos.agenda_ocupacion x
  ORDER BY 1, 2`;
const ARBOL = `SELECT to_jsonb(m) AS fila FROM servicios_educativos.materia_tree m ORDER BY id_tree`;
/** Lo que da `configuracion.materias`, y la tarifa de cada fila del catálogo. */
const MATERIAS = `SELECT DISTINCT ON (nombre) id_tree, nombre FROM servicios_educativos.materia_tree
  WHERE estado_registro IS NOT FALSE ORDER BY nombre, (tema = 'General' AND subtema = 'General') DESC, id_tree`;
const TARIFAS = `SELECT m.id_tree, t.precio_hora FROM servicios_educativos.materia_tree m
  LEFT JOIN LATERAL servicios_educativos.fn_tarifa_clase(m.id_tree, NULL, NULL, '2027-03-01') t ON true ORDER BY 1`;
/** Todo lo que define la base, para comparar dos llegadas. */
const FORMA = `SELECT format('%s.%s %s %s %s', table_schema, table_name, column_name, data_type, column_default) AS que
    FROM information_schema.columns WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
  UNION ALL SELECT conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid <> 0
  UNION ALL SELECT tgrelid::regclass || ' ' || pg_get_triggerdef(oid) FROM pg_trigger WHERE NOT tgisinternal
  UNION ALL SELECT indexdef FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog', 'pg_toast') ORDER BY 1`;

describe('Migraciones 110 a 113', () => {
  let e: Entorno;
  let antes: Fila[];
  let arbol: Fila[];
  let materias: Fila[];
  let tarifas: Fila[];
  beforeAll(async () => {
    e = await crearEntorno('clase_completa_anterior', {
      permisosReales: true,
      preparar: async (cliente) => {
        await migrarHastaAntesDe(cliente, '110');
        await cliente.query(DATOS);
        await cliente.query(`SET TIME ZONE 'America/La_Paz'`);
        antes = JSON.parse(JSON.stringify((await cliente.query(LEER)).rows));
        arbol = JSON.parse(JSON.stringify((await cliente.query(ARBOL)).rows));
        materias = (await cliente.query(MATERIAS)).rows;
        tarifas = (await cliente.query(TARIFAS)).rows;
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

  it('cada tema activo sin fila propia la recibe, y nada de lo que había cambia', async () => {
    const ahora: Fila[] = JSON.parse(JSON.stringify(await e.sql(ARBOL)));
    expect(ahora.slice(0, arbol.length)).toEqual(arbol);
    const nuevas = ahora.slice(arbol.length).map(({ fila }) => fila);
    const de = (materia: string) => nuevas.filter(({ nombre }) => nombre === materia).map(({ tema }) => tema);
    // Color ya la tenía, de baja; Tinta no tiene nada activo; General es la materia misma.
    expect(de('Dibujo')).toEqual(['Lápiz']);
    expect(nuevas).toHaveLength(31);
    expect(nuevas.every(({ subtema, estado_registro }) => subtema === 'General' && estado_registro)).toBe(true);
    expect(await e.sql(MATERIAS)).toEqual(materias);
    const quedan = await e.sql(TARIFAS);
    expect(quedan.slice(0, tarifas.length)).toEqual(tarifas);
    const [{ id_tree: lapiz }] = nuevas.filter(({ nombre }) => nombre === 'Dibujo');
    expect(quedan.find(({ id_tree }) => String(id_tree) === String(lapiz))?.precio_hora).toBe('90.00');
  });

  it('la segunda pasada no ejecuta nada, y volver a correrlas no cambia la base', async () => {
    const migrar = () =>
      spawnSync('node', ['scripts/migrate-prod.js'], {
        ...{ cwd: path.resolve(__dirname, '../..'), env: process.env, encoding: 'utf8' as const },
      });
    const forma = await e.sql(FORMA);
    const filas = await e.sql(ARBOL);
    const segunda = migrar();
    expect([segunda.status, /^RUN/m.test(segunda.stdout)]).toEqual([0, false]);
    // Con las que vinieron después: la 115 amplía la lista de avisos de la 113.
    const DESDE_110 = `FROM infraestructura.schema_migrations WHERE filename >= '110'`;
    const [{ cuantas }] = await e.sql(`SELECT COUNT(*)::int AS cuantas ${DESDE_110}`);
    expect(cuantas).toBeGreaterThanOrEqual(4);
    await e.sql(`DELETE ${DESDE_110}`);
    const otra = migrar();
    expect([otra.status, otra.stdout.match(/^RUN/gm)?.length]).toEqual([0, cuantas]);
    expect(await e.sql(FORMA)).toEqual(forma);
    expect(await e.sql(ARBOL)).toEqual(filas);
  });

  it('la base no acepta una nota vacía ni una repetición imposible', async () => {
    const falla = (sql: string, regla: RegExp) => expect(e.sql(sql)).rejects.toThrow(regla);
    await falla(`UPDATE servicios_educativos.cita SET nota = ' '`, /ck_cita_nota/);
    await falla(`UPDATE servicios_educativos.cita_serie SET cada_semanas = 9`, /ck_cita_serie_repeticion/);
    await falla(`UPDATE servicios_educativos.cita_serie SET termina_tras = 0`, /ck_cita_serie_repeticion/);
  });
});
