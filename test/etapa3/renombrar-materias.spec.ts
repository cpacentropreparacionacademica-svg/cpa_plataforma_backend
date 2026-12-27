import type { Fila } from '../etapa1/entorno';
import { crearEscenario, Escenario } from './agenda';

jest.setTimeout(240000);

/** Más con `SEMILLAS=40`. */
const SEMILLAS = Array.from({ length: Number(process.env.SEMILLAS ?? 6) }, (_, i) => i + 1);
const FECHAS = ['2026-02-01', '2026-07-01', '2027-03-01', '2028-01-01'];

/** El precio por hora es de la materia. Renombrar o mover filas del catálogo no lo cambia. */
describe('Renombrar o mover materias y temas conserva los precios', () => {
  let s: Escenario;
  let numero = 0;
  let base: string;
  beforeAll(async () => {
    s = await crearEscenario('renombrar_materias');
    await s.e.sql(
      `INSERT INTO servicios_educativos.tarifa_clase (id_tutor, id_estudiante, precio_hora, vigente_desde)
       VALUES ($1, NULL, 31, '2026-06-01'), (NULL, $2, 33, '2027-01-01')`,
      [s.tutorBeto, s.alumnos[1]],
    );
  });
  afterAll(() => s?.e.cerrar());
  beforeEach(() => {
    base = `Precio ${(numero += 1)} `;
  });

  const editar = (id: unknown, cuerpo: Fila) =>
    s.e.llamar('patch', `servicios_educativos/materia-tree/${String(id)}`, cuerpo, { usuario: s.administracion });
  const bien = async (id: unknown, cuerpo: Fila) => {
    const { status, body } = await editar(id, cuerpo);
    expect([status, body.error]).toEqual([200, undefined]);
  };
  /** Crea la fila `materia/tema/subtema` y da su id. */
  const fila = async (ruta: string, activa = true): Promise<string> => {
    const [nombre, tema, subtema] = ruta.split('/');
    const [{ id }] = await s.e.sql(
      `INSERT INTO servicios_educativos.materia_tree (nombre, tema, subtema, estado_registro) VALUES ($1, $2, $3, $4)
       RETURNING id_tree::text AS id`,
      [base + nombre, tema, subtema, activa],
    );
    return id;
  };
  const idDe = async (ruta: string) => {
    const [nombre, tema, subtema] = ruta.split('/');
    const [una] = await s.e.sql(
      `SELECT id_tree::text AS id FROM servicios_educativos.materia_tree WHERE (nombre, tema, subtema) = ($1, $2, $3)`,
      [base + nombre, tema, subtema],
    );
    return una?.id as string;
  };
  const tarifa = async (id: string, precio: number, desde = '2026-01-01', hasta: string | null = null) => {
    const [{ id: nueva }] = await s.e.sql(
      `INSERT INTO servicios_educativos.tarifa_clase (id_materia_tree, precio_hora, vigente_desde, vigente_hasta)
       VALUES ($1, $2, $3, $4) RETURNING id_tarifa_clase::text AS id`,
      [id, precio, desde, hasta],
    );
    return nueva as string;
  };
  const filas = (): Promise<Fila[]> =>
    s.e.sql(
      `SELECT id_tree::text AS id, substr(nombre, $2) AS nombre, tema, subtema, estado_registro AS activa
         FROM servicios_educativos.materia_tree WHERE starts_with(nombre, $1) ORDER BY id_tree`,
      [base, base.length + 1],
    );
  /** `{A: 'precios de A en cada fecha, solo y con cada tutor y alumno que tiene el suyo'}`, de las materias activas. */
  const precios = async (): Promise<Record<string, string>> =>
    Object.fromEntries(
      (
        await s.e.sql(
          `SELECT substr(m.nombre, $2) AS nombre, string_agg(COALESCE(
                    (SELECT precio_hora::int::text FROM servicios_educativos.fn_tarifa_clase(m.id, q.tutor, q.alumno, f)), '-'),
                    ' ' ORDER BY q.orden, f) AS precios
             FROM (SELECT nombre, min(id_tree) AS id FROM servicios_educativos.materia_tree m
                    WHERE starts_with(nombre, $1) AND estado_registro GROUP BY nombre) m
            CROSS JOIN unnest($3::date[]) f
            CROSS JOIN (VALUES (1, NULL::bigint, NULL::bigint), (2, $4::bigint, NULL), (3, NULL, $5::bigint)) q (orden, tutor, alumno)
            GROUP BY m.nombre`,
          [base, base.length + 1, FECHAS, s.tutorBeto, s.alumnos[1]],
        )
      ).map((una: Fila) => [una.nombre, una.precios]),
    );
  const hoy = async () =>
    Object.fromEntries(Object.entries(await precios()).map(([nombre, todos]) => [nombre, todos.split(' ')[2]]));
  const usar = async (id: string, dia: number) => {
    const { alumnos } = await s.crear({ id_materia: id, fecha: `2027-05-${String(dia).padStart(2, '0')}` });
    expect(alumnos).toHaveLength(1);
  };
  /** Lo que se cobró con cada tarifa. */
  const usadas = () =>
    s.e.sql(
      `SELECT id_tarifa_clase::text AS id, precio_hora, vigente_desde::text, vigente_hasta::text, estado_registro
         FROM servicios_educativos.tarifa_clase t
        WHERE EXISTS (SELECT 1 FROM servicios_educativos.cita_estudiante e WHERE e.id_tarifa_clase = t.id_tarifa_clase)
        ORDER BY id_tarifa_clase`,
    );

  it.each([true, false])(
    'pasar un tema a otra materia no le quita su tarifa a la primera (general: %s)',
    async (general) => {
      if (general) await fila('A/General/General');
      const [algebra] = [await fila('A/Álgebra/Ecuaciones'), await fila('A/Conjuntos/Uno')];
      const deB = await fila('B/Base/Uno');
      const cien = await tarifa(await idDe('A/Álgebra/General'), 100);
      await tarifa(deB, 50);
      await usar(await idDe('A/Álgebra/General'), 1 + Number(general));
      const antes = [await hoy(), await usadas()];
      expect(antes[0]).toEqual({ A: '100', B: '50' });
      await bien(algebra, { nombre: `${base}B` });
      expect([await hoy(), await usadas()]).toEqual(antes);
      // Queda en una fila activa de su materia: la general, si la tiene.
      const [donde] = await s.e.sql(
        `SELECT substr(nombre, $2) AS nombre, tema, m.estado_registro AS activa FROM servicios_educativos.materia_tree m
         JOIN servicios_educativos.tarifa_clase ON id_materia_tree = id_tree WHERE id_tarifa_clase = $1`,
        [cien, base.length + 1],
      );
      expect(donde).toEqual({ nombre: 'A', tema: general ? 'General' : 'Conjuntos', activa: true });
    },
  );

  it.each(['General', 'Álgebra', 'Conjuntos'])(
    'renombrar la materia fila por fila mantiene el precio en cada paso (empieza por %s)',
    async (primero) => {
      await fila('A/General/General');
      for (const tema of ['Álgebra', 'Conjuntos']) for (const sub of ['Uno', 'Dos']) await fila(`A/${tema}/${sub}`);
      const vieja = await tarifa(await idDe('A/General/General'), 90, '2026-01-01', '2026-12-31');
      const actual = await tarifa(await idDe('A/Álgebra/General'), 100, '2026-06-01');
      const [{ A: precio }, todas] = [await precios(), await filas()];
      const orden = [...todas].sort((a, b) => Number(b.tema === primero) - Number(a.tema === primero));
      for (const { id } of orden) {
        await bien(id, { nombre: `${base}Nueva` });
        for (const cada of Object.values(await precios())) expect(cada).toBe(precio);
      }
      expect(await precios()).toEqual({ Nueva: precio });
      expect(await filas()).toEqual(todas.map((una) => ({ ...una, nombre: 'Nueva' })));
      // Las tarifas son las mismas, sin copias: siguen a la materia.
      const quedan = await s.e.sql(
        `SELECT id_tarifa_clase::text AS id FROM servicios_educativos.tarifa_clase
           JOIN servicios_educativos.materia_tree ON id_tree = id_materia_tree
          WHERE starts_with(nombre, $1) ORDER BY id_tarifa_clase`,
        [base],
      );
      expect(quedan.map(({ id }) => id)).toEqual([vieja, actual]);
    },
  );

  it('en lote, o con SQL en una sola orden, las tarifas también siguen a la materia', async () => {
    await fila('A/General/General');
    for (const sub of ['Uno', 'Dos']) await fila(`A/Álgebra/${sub}`);
    await tarifa(await idDe('A/General/General'), 90, '2026-01-01');
    await tarifa(await idDe('A/Álgebra/General'), 100, '2026-06-01');
    const cuales = () =>
      s.e.sql(
        `SELECT id_tarifa_clase AS id, precio_hora, vigente_desde::text, t.estado_registro FROM servicios_educativos.tarifa_clase t
           JOIN servicios_educativos.materia_tree ON id_tree = id_materia_tree WHERE starts_with(nombre, $1) ORDER BY 1`,
        [base],
      );
    const [{ A: precio }, suyas] = [await precios(), await cuales()];
    const items = (await filas()).map(({ id }) => ({ id_tree: id, nombre: `${base}B` }));
    const ruta = 'servicios_educativos/materia-tree/batch';
    expect((await s.e.llamar('put', ruta, { items }, { usuario: s.administracion })).status).toBe(200);
    expect([await precios(), await cuales()]).toEqual([{ B: precio }, suyas]);
    const [de, a] = [`${base}B`, `${base}C`];
    await s.e.sql(`UPDATE servicios_educativos.materia_tree SET nombre = $2 WHERE nombre = $1`, [de, a]);
    expect([await precios(), await cuales()]).toEqual([{ C: precio }, suyas]);
  });

  it('una materia que se une entera a otra que ya existe toma el precio de esa', async () => {
    const x = await fila('A/Álgebra/Uno');
    await tarifa(x, 100);
    await tarifa(await fila('B/Base/Uno'), 50);
    await usar(x, 5);
    await bien(x, { nombre: `${base}B` });
    expect(await hoy()).toEqual({ B: '50' });
  });

  it('una materia que solo tenía ese tema conserva su precio al recibir otro igual', async () => {
    const x = await fila('A/Álgebra/General');
    await fila('A/Base/Uno');
    await tarifa(x, 100);
    await fila('B/Álgebra/General');
    const antes = await hoy();
    await bien(x, { nombre: `${base}B` });
    expect(await hoy()).toEqual(antes);
  });

  it('con dos tarifas desde el mismo día, el cambio que alteraría el precio se rechaza entero', async () => {
    const general = await fila('A/General/General');
    await fila('A/Álgebra/Uno');
    await tarifa(general, 60);
    await tarifa(await idDe('A/Álgebra/General'), 90);
    const antes = [await precios(), await filas()];
    const { status, body } = await editar(general, { tema: 'Repaso' });
    expect([status, body.error.code]).toEqual([409, 'REGLA_NO_CUMPLIDA']);
    expect(body.message).toMatch(/dos tarifas/);
    expect([await precios(), await filas()]).toEqual(antes);
  });

  it.each(SEMILLAS)('al azar (%i): ningún cambio mueve el precio de nadie', async (semilla) => {
    let estado = semilla * 7919;
    const azar = (n: number) => (estado = (estado * 48271) % 2147483647) % n;
    const uno = <T>(lista: T[]) => lista[azar(lista.length)];
    const [materias, temas, subtemas] = [
      ['A', 'B', 'C', 'D'],
      ['General', 'T1', 'T2', 'T3'],
      ['General', 'u', 'v'],
    ];
    const dias = ['2026-01-01', '2026-03-01', '2026-05-01', '2026-08-01', '2027-01-01', '2027-06-01'];
    for (let i = 0; i < 14; i += 1) {
      const ruta = `${uno(materias.slice(0, 3))}/${uno(temas)}/${uno(subtemas)}`;
      if (!(await idDe(ruta))) await fila(ruta, azar(5) > 0);
    }
    // En las pares, una materia puede tener dos tarifas desde el mismo día: el cambio puede rechazarse.
    const empates = semilla % 2 === 0;
    const rechazos = ['DUPLICADO', ...(empates ? ['REGLA_NO_CUMPLIDA'] : [])];
    for (const materia of materias.slice(0, 3))
      for (const dia of dias.filter(() => azar(2))) {
        const suyas = (await filas()).filter(({ nombre }) => nombre === materia);
        const hasta = azar(3) ? null : `${dia.slice(0, 4)}-12-31`;
        const donde = suyas.length ? uno(suyas).id : null;
        if (donde) await tarifa(donde, 40 + azar(100), dia, hasta);
        const otra = suyas.find(({ id }) => id !== donde);
        if (empates && otra && !azar(3)) await tarifa(otra.id, 40 + azar(100), dia);
      }
    for (const { id, activa } of await filas())
      if (activa && !azar(4)) await usar(id, 6 + azar(24)).catch(() => undefined);
    let hechos = 0;
    for (let i = 0; i < 60; i += 1) {
      const [antes, cuales, cobrado] = [await precios(), await filas(), await usadas()];
      const { id, nombre } = uno(cuales);
      const cuerpo: Fila = azar(3) ? { nombre: base + uno(materias) } : {};
      if (!cuerpo.nombre || !azar(3)) cuerpo.tema = uno(temas);
      const { status, body } = await editar(id, cuerpo);
      const [despues, quedan] = [await precios(), await filas()];
      const paso = `${semilla}/${i} ${id} ${nombre} → ${JSON.stringify(cuerpo)} ${status}`;
      if (status !== 200) {
        expect([paso, status, rechazos.includes(body.error.code)]).toEqual([paso, 409, true]);
        expect([paso, despues, quedan]).toEqual([paso, antes, cuales]);
        continue;
      }
      hechos += 1;
      const a = quedan.find((una) => una.id === id)?.nombre as string;
      for (const [materia, precio] of Object.entries(despues))
        // La que no existía toma el de la materia de donde salió.
        expect([paso, materia, precio]).toEqual([
          paso,
          materia,
          antes[materia] ?? (materia === a ? antes[nombre] : 'nueva'),
        ]);
      const precio = ({ id: cual, precio_hora, vigente_desde, vigente_hasta }: Fila) => [
        ...[cual, precio_hora, vigente_desde, vigente_hasta],
      ];
      expect((await usadas()).map(precio)).toEqual(cobrado.map(precio));
    }
    expect(hechos).toBeGreaterThan(15);
  });
});
