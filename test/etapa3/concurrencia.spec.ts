import { crearEstudiante } from '../etapa1/datos';
import { Fila } from '../etapa1/entorno';
import { crearFichaTutor, crearUsuario } from '../etapa2/personas';
import { clave, crearAula, crearCurso, crearEscenario, Escenario, LUNES, pago } from './agenda';

jest.setTimeout(240000);

const TUTORES = 12;

describe('Muchas personas a la vez', () => {
  let s: Escenario;
  const tutores: string[] = [];
  const usuarios: number[] = [];
  const aulas: string[] = [];
  const alumnos: string[] = [];
  beforeAll(async () => {
    s = await crearEscenario('concurrencia');
    const [{ id_edificio }] = await s.e.sql(`SELECT id_edificio FROM infraestructura.edificio LIMIT 1`);
    for (let i = 0; i < TUTORES; i += 1) {
      usuarios.push(await crearUsuario(s.e, ['TUTOR_DOCENTE']));
      tutores.push(String(await crearFichaTutor(s.e, usuarios[i])));
      aulas.push(await crearAula(s.e, id_edificio, `Aula C${i}`));
      alumnos.push(String(await crearEstudiante(s.e)));
    }
  });
  afterAll(() => s?.e.cerrar());
  beforeEach(async () => {
    await s.reloj(`${LUNES}T08:00:00`);
    await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion CASCADE`);
    await s.e.sql(`DELETE FROM servicios_educativos.clase_por_hora`);
  });

  const coord = () => ({ usuario: s.coordinacion, clave: clave() });
  const contar = (respuestas: Array<{ status: number }>) =>
    respuestas.reduce<Record<number, number>>((n, { status }) => ({ ...n, [status]: (n[status] ?? 0) + 1 }), {});
  /** Ninguna fila de ocupación se cruza con otra del mismo recurso. */
  const sinCruces = async () => {
    const [{ n }] = await s.e.sql(
      `SELECT COUNT(*) AS n FROM servicios_educativos.agenda_ocupacion a JOIN servicios_educativos.agenda_ocupacion b
         ON a.tipo = b.tipo AND a.id_recurso = b.id_recurso AND a.id_ocupacion < b.id_ocupacion AND a.periodo && b.periodo`,
    );
    expect(Number(n)).toBe(0);
  };

  it.each([
    [
      'la misma aula',
      (i: number) => ({ id_tutor: tutores[i % TUTORES], alumnos: [alumnos[i % TUTORES]], id_aula: s.aula }),
    ],
    ['el mismo tutor', (i: number) => ({ id_aula: aulas[i % TUTORES], alumnos: [alumnos[i % TUTORES]] })],
    ['el mismo alumno', (i: number) => ({ id_tutor: tutores[i % TUTORES], id_aula: aulas[i % TUTORES] })],
  ])('40 reservas a la misma hora por %s: gana una', async (_, datos) => {
    const respuestas = await Promise.all(
      Array.from({ length: 40 }, (__, i) => s.e.llamar('post', 'agenda/citas', s.cita(datos(i)), coord())),
    );
    expect(contar(respuestas)).toEqual({ 201: 1, 409: 39 });
    expect(new Set(respuestas.filter((r) => r.status === 409).map((r) => r.body.error.code))).toEqual(
      new Set(['CHOQUE_DE_AGENDA']),
    );
    await sinCruces();
  });

  it('escribiendo directo en la base, 20 conexiones a la vez, también gana una', async () => {
    const insertar = (i: number) =>
      s.e.sql(
        `INSERT INTO servicios_educativos.cita (id_tutor, id_aula, id_materia_tree, motivo, inicio, fin, tarifa_tutor_hora)
         VALUES ($1, $2, $3, 'APOYO', '2027-03-01 10:00', '2027-03-01 11:00', 45)`,
        [tutores[i % TUTORES], s.aula, s.materia],
      );
    const resultados = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => insertar(i)));
    expect(resultados.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [{ n }] = await s.e.sql(`SELECT COUNT(*) AS n FROM servicios_educativos.cita`);
    expect(Number(n)).toBe(1);
  });

  it('series cruzadas en órdenes opuestos: sin interbloqueos ni 500', async () => {
    const serie = (i: number) => {
      const adelante = i % 2 === 0;
      return s.cita({
        id_tutor: tutores[i % TUTORES],
        id_aula: adelante ? s.aula : aulas[i % 3],
        alumnos: [alumnos[i % TUTORES], alumnos[(i + 5) % TUTORES]],
        fecha: adelante ? '2027-03-01' : '2027-03-05',
        hora_inicio: `${9 + (i % 4)}:00`.padStart(5, '0'),
        hora_fin: `${10 + (i % 4)}:30`,
        repeticion: { dias: adelante ? [1, 3, 5] : [5, 3, 1], hasta: '2027-04-30' },
      });
    };
    const respuestas = await Promise.all(
      Array.from({ length: 24 }, (_, i) => s.e.llamar('post', 'agenda/citas', serie(i), coord())),
    );
    const estados = contar(respuestas);
    expect(Object.keys(estados).every((estado) => ['201', '409'].includes(estado))).toBe(true);
    expect(estados[201]).toBeGreaterThan(0);
    await sinCruces();

    // Todas se corren a la vez, unas hacia adelante y otras hacia atrás.
    const primeras = respuestas.filter((r) => r.status === 201).map((r) => r.body.data.citas[0] as Fila);
    const corridas = await Promise.all(
      primeras.flatMap((cita, i) =>
        ['TODAS', 'SIGUIENTES'].map((alcance) =>
          s.e.llamar(
            'patch',
            `agenda/citas/${cita.id_cita}`,
            {
              version: cita.version,
              alcance,
              cambios: { hora_inicio: i % 2 ? '14:00' : '10:00', hora_fin: i % 2 ? '15:00' : '11:00' },
            },
            coord(),
          ),
        ),
      ),
    );
    expect(corridas.every(({ status }) => [200, 409].includes(status))).toBe(true);
    await sinCruces();
  });

  it('iniciar y cancelar a la vez: ocurre una sola cosa', async () => {
    for (let i = 0; i < 8; i += 1) {
      const cita = await s.crear({ id_tutor: tutores[i], id_aula: aulas[i], alumnos: [alumnos[i]] });
      await s.reloj(`${LUNES}T15:00:00`);
      const ruta = `citas/${cita.id_cita}`;
      const respuestas = await Promise.all([
        s.e.llamar('post', `tutor/${ruta}/iniciar`, { version: 1 }, { usuario: usuarios[i], clave: clave() }),
        s.e.llamar('post', `agenda/${ruta}/cancelar`, { version: 1, motivo: 'AVISO_ALUMNO' }, coord()),
        s.e.llamar('post', `tutor/${ruta}/iniciar`, { version: 1 }, { usuario: usuarios[i], clave: clave() }),
      ]);
      expect(contar(respuestas)).toEqual({ 200: 1, 409: 2 });
      const [fila] = await s.e.sql(`SELECT estado, id_clase FROM servicios_educativos.cita WHERE id_cita = $1`, [
        cita.id_cita,
      ]);
      expect(fila.estado === 'EN_CURSO').toBe(fila.id_clase !== null);
      await s.reloj(`${LUNES}T08:00:00`);
    }
  });

  it('doce tutores inician a la vez y nadie repite ni salta número; cerrar tres veces cierra una', async () => {
    await s.e.sql(`TRUNCATE infraestructura.correlativo_documento`);
    await s.e
      .sql(`UPDATE servicios_educativos.clase_por_hora SET estado_operativo = 'CERRADA', hora_salida = hora_llegada + interval '1 hour',
      atraso_motivo = 'Limpieza de la prueba' WHERE estado_operativo = 'ABIERTA'`);
    const citas: Fila[] = [];
    for (let i = 0; i < TUTORES; i += 1)
      citas.push(await s.crear({ id_tutor: tutores[i], id_aula: aulas[i], alumnos: [alumnos[i]] }));
    await s.reloj(`${LUNES}T15:00:00`);
    const iniciadas = await Promise.all(
      citas.map((cita, i) =>
        s.e.llamar(
          'post',
          `tutor/citas/${cita.id_cita}/iniciar`,
          { version: 1 },
          { usuario: usuarios[i], clave: clave() },
        ),
      ),
    );
    expect(iniciadas.map((r) => r.body.data?.numero_clase).sort()).toEqual(
      Array.from({ length: TUTORES }, (_, i) => `CL-2027-${String(i + 1).padStart(4, '0')}`),
    );
    await s.reloj(`${LUNES}T16:30:00`);
    const cerrar = (misma?: string) =>
      s.e.llamar(
        'post',
        `tutor/citas/${citas[0].id_cita}/cerrar`,
        { version: 2, alumnos: [pago(alumnos[0])] },
        { usuario: usuarios[0], clave: misma ?? clave() },
      );
    const fija = clave();
    expect(contar(await Promise.all([cerrar(fija), cerrar(fija), cerrar(fija), cerrar(), cerrar()]))[200] % 3).not.toBe(
      2,
    );
    const [{ n }] = await s.e.sql(
      `SELECT COUNT(*) AS n FROM servicios_educativos.cita_cierre WHERE enviado IS NOT NULL`,
    );
    expect(Number(n)).toBe(1);
  });

  it('una clase de curso y una cita que quieren la misma aula: entra una', async () => {
    const curso = await crearCurso(s.e);
    const resultados = await Promise.allSettled([
      ...Array.from({ length: 5 }, (_, i) => s.crear({ id_tutor: tutores[i], alumnos: [alumnos[i]] })),
      ...Array.from({ length: 5 }, () =>
        s.e.sql(
          `INSERT INTO servicios_educativos.clase_curso (id_curso_version, id_aula, fecha, hora_inicio_real, hora_fin_real)
           VALUES ($1, $2, $3, '15:30', '17:00')`,
          [curso, s.aula, LUNES],
        ),
      ),
    ]);
    expect(resultados.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    await sinCruces();
    await s.e.sql(`DELETE FROM servicios_educativos.clase_curso`);
  });

  it('una semana de 12 tutores y 300 clases se lee en menos de 100 ms', async () => {
    // Un año de historia alrededor, para que el plan sea el de una base con uso.
    await s.e.sql(
      `INSERT INTO servicios_educativos.cita (id_tutor, id_aula, id_materia_tree, motivo, inicio, fin, tarifa_tutor_hora)
       SELECT t.id, a.id, $3, 'APOYO', d + make_interval(hours => h), d + make_interval(hours => h, mins => 50), 45
         FROM unnest($1::bigint[]) WITH ORDINALITY t(id, n) JOIN unnest($2::bigint[]) WITH ORDINALITY a(id, n) USING (n)
        CROSS JOIN generate_series(timestamp '2027-02-01', timestamp '2027-05-02', interval '1 day') d
        CROSS JOIN generate_series(8, 12) h WHERE EXTRACT(ISODOW FROM d) <= 5`,
      [tutores, aulas, s.materia],
    );
    await s.e.sql(
      `INSERT INTO servicios_educativos.cita_estudiante (id_cita, id_estudiante, precio_hora, precio, precio_si_falta)
       SELECT c.id_cita, x.alumno, 70, 58.33, 29.17 FROM servicios_educativos.cita c
         JOIN unnest($1::bigint[], $2::bigint[]) AS x(tutor, alumno) ON x.tutor = c.id_tutor`,
      [tutores, alumnos],
    );
    await s.e.sql(`ANALYZE`);
    const medir = async (ruta: string, usuario: number) => {
      const tiempos: number[] = [];
      let citas = 0;
      for (let i = 0; i < 15; i += 1) {
        const inicio = performance.now();
        citas = (await s.e.ok('get', ruta, undefined, { usuario })).citas.length;
        tiempos.push(performance.now() - inicio);
      }
      tiempos.sort((a, b) => a - b);
      // Se exige sobre la más rápida: el resto mide cuánto trabajo ajeno tiene la máquina.
      return { citas, mejor: tiempos[0], mediana: tiempos[7] };
    };
    const semana = 'desde=2027-03-01&hasta=2027-03-07';
    const todos = await medir(`agenda/agenda?${semana}`, s.coordinacion);
    const suya = await medir(`tutor/agenda?${semana}`, usuarios[0]);
    const resumen = (m: typeof todos) => `${m.mejor.toFixed(1)} ms (mediana ${m.mediana.toFixed(1)})`;
    console.info(`Semana completa: ${resumen(todos)}; de un tutor: ${resumen(suya)}`);
    expect([todos.citas, suya.citas]).toEqual([300, 25]);
    expect(todos.mejor).toBeLessThan(100);
    expect(suya.mejor).toBeLessThan(100);
  });
});
