import { sumarDias } from '../../src/modules/agenda/dominio/fechas';
import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { Calendario, crearCalendario, fallo, hecho } from './calendario';

jest.setTimeout(400000);

let s: Calendario;
beforeAll(async () => {
  s = await crearCalendario('estable');
});
beforeEach(() => s.reloj('2027-03-01T08:00:00'));
afterEach(() =>
  s.e.sql(`UPDATE servicios_educativos.clase_curso SET estado = 'Cancelada' WHERE estado IN ('Programada', 'En curso')
            AND NOT EXISTS (SELECT 1 FROM contabilidad.pago_tutor_detalle d WHERE d.vigente AND d.id_clase_curso = clase_curso.id_clase_curso)`),
);
afterAll(() => s?.e.cerrar());

const dia = (nombre: string, desde = '08:00', hasta = '10:00') => ({ dia: nombre, desde, hasta });
/** Sin tutor ni aula: nada más que el propio curso puede impedir una clase repetida. */
const solo = (cambios: Fila = {}) => s.curso({ id_tutor: undefined, ...cambios });
const ids = async (curso: string) => (await s.clases(curso)).map(({ id }) => id);
const tras = (n: number, cada_semanas = 1) => ({ cada_semanas, termina: { tras: n } });
const hasta = (fecha: string, cada_semanas = 1) => ({ cada_semanas, termina: { fecha } });
const anotar = (id: string) =>
  s.e.sql(
    `INSERT INTO servicios_educativos.asistencia_clase_curso (id_clase_curso, id_estudiante, estado_asistencia) VALUES ($1, $2, 'Asistió') ON CONFLICT DO NOTHING`,
    [id, s.alumnos[0]],
  );
const finDe = async (curso: string) =>
  (
    await s.e.sql(`SELECT fecha_fin::text AS fin FROM servicios_educativos.curso_version WHERE id_curso_version = $1`, [
      curso,
    ])
  )[0].fin;

describe('Al correr las clases', () => {
  it('la semana que queda vacía no se rellena', async () => {
    const curso = await solo();
    await s.reloj('2027-03-10T08:00:00');
    hecho(await s.mover((await ids(curso))[2], { alcance: 'SIGUIENTES', cambios: { fecha: '2027-03-23' } }));
    expect(await s.fechas(curso)).toEqual(['2027-03-02', '2027-03-09', '2027-03-23', '2027-03-30', '2027-04-06']);
    await s.estable(curso);
    hecho(await s.repetir(curso, await s.regla(curso)));
    expect(await s.fechas(curso)).toHaveLength(5);
  });

  it.each([{ tutor: true }, { tutor: false }])(
    'en múltiplos de su intervalo no choca ni se repite (%p)',
    async ({ tutor }) => {
      const curso = await solo({
        ...(tutor && { id_tutor: s.tutorAna }),
        fecha_fin: undefined,
        repeticion: tras(4, 2),
      });
      const [, segunda] = await ids(curso);
      hecho(await s.mover(segunda, { alcance: 'SIGUIENTES', cambios: { fecha: '2027-03-30' } }));
      expect(await s.fechas(curso)).toEqual(['2027-03-02', '2027-03-30', '2027-04-13', '2027-04-27']);
      await s.estable(curso);
      hecho(await s.mover((await ids(curso))[0], { alcance: 'TODAS', cambios: { fecha: '2027-03-16' } }));
      await s.estable(curso);
    },
  );

  it('cada 2 semanas en varios días se corre dentro de la misma semana, o se dice qué hacer', async () => {
    const curso = await solo({ fecha_fin: undefined, repeticion: tras(4, 2), horario: [dia('lunes'), dia('viernes')] });
    const antes = await s.fechas(curso);
    const [, viernes] = await ids(curso);
    const respuesta = await s.mover(viernes, { alcance: 'SIGUIENTES', cambios: { fecha: '2027-03-08' } });
    expect(fallo(respuesta)).toEqual([422, 'REGLA_NO_CUMPLIDA', 'fecha']);
    expect(respuesta.body.message).toContain('dentro de la misma semana');
    expect(await s.fechas(curso)).toEqual(antes);
    hecho(await s.mover(viernes, { alcance: 'SIGUIENTES', cambios: { fecha: '2027-03-06' } }));
    await s.estable(curso);
    hecho(await s.mover((await ids(curso))[1], { alcance: 'ESTA', cambios: { fecha: '2027-03-09' } }));
    await s.estable(curso);
  });

  it('no pasa del año, ni encima de otra clase del mismo curso', async () => {
    const curso = await solo();
    const [primera, segunda] = await ids(curso);
    for (const alcance of ['ESTA', 'SIGUIENTES']) {
      expect(fallo(await s.mover(segunda, { alcance, cambios: { fecha: '2028-03-14' } }))).toEqual([
        ...[422, 'REGLA_NO_CUMPLIDA', 'fecha'],
      ]);
    }
    const choque = await s.mover(primera, {
      cambios: { fecha: '2027-03-09', hora_inicio: '09:00', hora_fin: '11:00' },
    });
    expect(fallo(choque)).toEqual([409, 'CHOQUE_DE_AGENDA']);
    expect(choque.body.error.choques).toEqual([
      { fecha: '2027-03-09', tipo: 'CURSO', mensaje: 'Este curso ya tiene otra clase de 08:00 a 10:00' },
    ]);
  });

  it('mover o cancelar la última cambia hasta cuándo se puede matricular', async () => {
    const curso = await solo();
    const ultima = (await ids(curso))[4];
    hecho(await s.mover(ultima, { cambios: { fecha: '2027-04-08' } }));
    expect(await finDe(curso)).toBe('2027-04-08');
    await s.estable(curso);
    hecho(await s.mover(ultima, { cambios: { fecha: '2027-03-25' } }));
    expect(await finDe(curso)).toBe('2027-03-25');
    await s.estable(curso);
    hecho(await s.cancelar(ultima));
    expect(await finDe(curso)).toBe('2027-03-23');
    await s.estable(curso);
    await s.reloj('2027-03-24T08:00:00');
    const { body } = await s.reg('matricula', {
      id_curso_version: curso,
      id_estudiante: s.alumnos[2],
      cobro: { efectivo: '400' },
    });
    expect(body.error.code).toBe('CURSO_TERMINADO');
    await s.estable(curso);
  });
});

describe('Una clase cancelada no vuelve sola', () => {
  it('«tras N» baja y la ficha dice las que hay; alargar es aparte', async () => {
    const curso = await solo({ fecha_fin: undefined, repeticion: tras(5) });
    const [, segunda] = await ids(curso);
    const { sesion } = hecho(await s.cancelar(segunda));
    expect(sesion.repeticion).toMatchObject({ termina: { tras: 4 }, sin_clases: ['2027-03-09'] });
    expect(sesion.repeticion.texto).toContain('4 clases');
    await s.estable(curso);
    const { fechas } = await s.previa(curso, { ...(await s.regla(curso)), repeticion: tras(5) });
    expect(fechas).toEqual({ creadas: ['2027-04-06'], cambiadas: [], canceladas: [] });
  });

  it('se recuerda aunque el curso termine después por una ya anotada', async () => {
    const curso = await solo();
    const [, , tercera, , quinta] = await ids(curso);
    await anotar(quinta);
    expect(hecho(await s.cancelar(tercera, { alcance: 'SIGUIENTES' })).canceladas).toBe(2);
    expect((await s.regla(curso)).sin_clases).toEqual(['2027-03-16', '2027-03-23']);
    await s.estable(curso);
    // Quitarla de los días sin clase es pedir que vuelva.
    const { fechas } = await s.previa(curso, { ...(await s.regla(curso)), sin_clases: ['2027-03-16'] });
    expect(fechas.creadas).toEqual(['2027-03-23']);
  });
});

it('lo hecho en la pantalla «Clases» se respeta', async () => {
  const curso = await solo({ fecha_fin: '2027-04-30' });
  const [a, b, c, d, e] = await ids(curso);
  hecho(await s.pantalla('patch', { estado: 'Cancelada' }, a));
  hecho(await s.pantalla('patch', { fecha: '2027-03-11' }, b));
  hecho(await s.pantalla('patch', { estado_registro: false }, c));
  hecho(await s.pantalla('patch', { estado: 'Reprogramada' }, d));
  hecho(await s.pantalla('patch', { hora_inicio_real: '15:00', hora_fin_real: '17:00' }, e));
  const nueva = {
    id_curso_version: Number(curso),
    modalidad: 'Online',
    hora_inicio_real: '08:00',
    hora_fin_real: '10:00',
  };
  for (const fecha of ['2027-03-20', '2027-05-04']) hecho(await s.pantalla('post', { ...nueva, fecha }));
  const antes = await s.clases(curso);
  await s.estable(curso);
  hecho(await s.repetir(curso, await s.regla(curso)));
  expect((await s.clases(curso)).map(({ id, fecha, desde, viva }) => [id, fecha, desde, viva])).toEqual(
    antes.map(({ id, fecha, desde, viva }) => [id, fecha, desde, viva]),
  );
  // Al cambiar los días se van las de la repetición; las puestas a mano siguen.
  hecho(await s.repetir(curso, { horario: [dia('lunes')], repeticion: hasta('2027-03-31') }));
  expect(await s.fechas(curso)).toEqual([
    ...['2027-03-08', '2027-03-11', '2027-03-15', '2027-03-20', '2027-03-22', '2027-03-29', '2027-05-04'],
  ]);
  await s.estable(curso);
});

it('la clase de hoy no desaparece al adelantar la hora', async () => {
  const curso = await solo({ horario: [dia('martes', '14:00', '16:00')] });
  await s.reloj('2027-03-09T12:00:00');
  const cuerpo = { horario: [dia('martes', '09:00', '11:00')], repeticion: hasta('2027-03-31') };
  expect((await s.previa(curso, cuerpo)).fechas).toEqual({
    ...{ creadas: [], canceladas: [], cambiadas: ['2027-03-16', '2027-03-23', '2027-03-30'] },
  });
  hecho(await s.repetir(curso, cuerpo));
  expect((await s.clases(curso)).map(({ desde, viva }) => `${desde} ${viva}`)).toEqual([
    ...['14:00 true', '14:00 true', '09:00 true', '09:00 true', '09:00 true'],
  ]);
  await s.estable(curso);
});

it('la semana desde la que se cuenta se guarda al crear, y el grupo siguiente es del mismo curso', async () => {
  const curso = await solo({ fecha_fin: undefined, repeticion: tras(3, 2) });
  await s.e.sql(
    `UPDATE servicios_educativos.curso_version SET fecha_inicio = '2027-02-22' WHERE id_curso_version = $1`,
    [curso],
  );
  await s.estable(curso);
  expect((await s.previa(curso, { ...(await s.regla(curso)), repeticion: tras(4, 2) })).fechas.creadas).toEqual([
    '2027-04-13',
  ]);
  const otro = await s.reg(
    'curso',
    {
      curso: { nombre: clave() },
      fecha_inicio: '2027-05-03',
      fecha_fin: '2027-05-31',
      horario: [dia('martes')],
      repite_a: curso,
    },
    s.administracion,
  );
  expect(fallo(otro)).toEqual([422, 'REGLA_NO_CUMPLIDA', 'repite_a']);
});

describe('Cualquier serie de cambios deja la repetición estable', () => {
  /** Siempre los mismos números: si falla, falla igual la próxima vez. */
  const azar = (semilla: number) => () => {
    semilla = (semilla * 48271) % 2147483647;
    return semilla / 2147483647;
  };
  const FORMAS: Fila[] = [
    { fecha_fin: '2027-04-30' },
    { fecha_fin: undefined, repeticion: tras(6) },
    { fecha_fin: undefined, repeticion: tras(5, 2) },
    {
      fecha_fin: undefined,
      repeticion: hasta('2027-05-15', 2),
      horario: [dia('lunes'), dia('jueves', '15:00', '17:00')],
    },
    { fecha_fin: '2027-04-15', horario: [dia('martes'), dia('miercoles'), dia('domingo', '09:00', '11:00')] },
  ];

  it.each(Array.from({ length: 40 }, (_, i) => i + 1))('serie %i', async (semilla) => {
    const siguiente = azar(semilla * 7919);
    const uno = <T>(lista: T[]): T => lista[Math.floor(siguiente() * lista.length)];
    const curso = await solo(FORMAS[semilla % FORMAS.length]);
    const hechos: string[] = [];
    let hoy = '2027-03-01';
    let guardados = 0;
    for (let paso = 0; paso < 7; paso += 1) {
      const libres = (await s.clases(curso)).filter(({ estado, fecha }) => estado === 'Programada' && fecha > hoy);
      if (!libres.length) break;
      const { id, fecha } = uno(libres);
      const alcance = uno(['ESTA', 'SIGUIENTES', 'TODAS']);
      const cerca = sumarDias(fecha, uno([-14, -7, -3, -1, 1, 2, 7, 14, 21]));
      const horas = { hora_inicio: '10:00', hora_fin: '12:00' };
      const accion = uno<[string, () => Promise<{ status: number }>]>([
        ['mover', () => s.mover(id, { alcance, cambios: { fecha: cerca } })],
        ['mover', () => s.mover(id, { alcance, cambios: { fecha: cerca, ...horas } })],
        ['hora', () => s.mover(id, { alcance, cambios: horas })],
        ['cancelar', () => s.cancelar(id, { alcance: uno(['ESTA', 'ESTA', 'SIGUIENTES']) })],
        [
          'no se dio',
          async () => {
            const pasadas = (await s.clases(curso)).filter((una) => una.viva && una.fecha <= hoy);
            return pasadas.length ? s.cancelar(uno(pasadas).id) : { status: 409 };
          },
        ],
        ['pantalla mueve', () => s.pantalla('patch', { fecha: cerca }, id)],
        ['pantalla cancela', () => s.pantalla('patch', { estado: 'Cancelada' }, id)],
        [
          'pantalla agrega',
          () =>
            s.pantalla('post', {
              ...{ id_curso_version: Number(curso), modalidad: 'Online', fecha: cerca },
              ...{ hora_inicio_real: '18:00', hora_fin_real: '19:00' },
            }),
        ],
        [
          'días',
          () =>
            s.repetir(curso, {
              horario: [dia(uno(['lunes', 'viernes', 'martes']))],
              repeticion: hasta('2027-05-10', uno([1, 2])),
            }),
        ],
        [
          'avanza',
          async () => {
            hoy = sumarDias(hoy, 6);
            await s.reloj(`${hoy}T12:00:00`);
            await anotar(id);
            return { status: 200 };
          },
        ],
      ]);
      const encimadas = await s.encimadas(curso);
      const { status } = await accion[1]();
      if (status >= 500) throw new Error(`${accion[0]} respondió ${status}`);
      if (status < 300) guardados += 1;
      hechos.push(`${accion[0]} ${alcance} ${fecha}→${cerca} (${status})`);
      try {
        await s.estable(curso);
        // La pantalla anterior sí deja dos a la vez cuando no hay tutor ni aula.
        if (!accion[0].startsWith('pantalla')) expect(await s.encimadas(curso)).toBeLessThanOrEqual(encimadas);
      } catch (error) {
        throw new Error(`Tras: ${hechos.join('; ')}\n${(error as Error).message}`);
      }
    }
    expect(guardados).toBeGreaterThan(0);
  });
});

describe('La asistencia de una clase pagada', () => {
  let clase: string;
  let alumnos: string[];
  const marcas = (...estados: string[]) => ({
    asistencias: estados.map((estado_asistencia, i) => ({ id_estudiante: alumnos[i], estado_asistencia })),
  });
  const PAGADA = 'Esta clase ya está en un pago. Anula primero la liquidación.';
  const exigePago = ({ status, body }: { status: number; body: Fila }) =>
    expect([status, body.message]).toEqual([409, PAGADA]);
  const coordina = (cuerpo: Fila) =>
    s.e.llamar('put', `agenda/cursos/sesiones/${clase}/asistencia`, cuerpo, { usuario: s.coordinacion });

  it('no pasa de con presentes a sin presentes, por ninguna de las tres puertas', async () => {
    const curso = await s.curso();
    alumnos = s.alumnos.slice(0, 2);
    for (const alumno of alumnos) await s.matricular(curso, alumno);
    [clase] = await ids(curso);
    await s.reloj('2027-03-02T12:00:00');
    hecho(await coordina(marcas('Asistió', 'Falta')));
    const pago = await s.contaOk('liquidaciones', { id_tutor: s.tutorAna, desde: '2027-03-01', hasta: '2027-03-02' });
    exigePago(await coordina(marcas('Falta', 'Falta')));
    exigePago(
      await s.e.llamar('put', `tutor/clases-curso/${clase}/asistencia`, marcas('Falta', 'Falta'), { usuario: s.ana }),
    );
    const [{ id }] = await s.e.sql(
      `SELECT id_asistencia AS id FROM servicios_educativos.asistencia_clase_curso WHERE id_clase_curso = $1 AND id_estudiante = $2`,
      [clase, alumnos[0]],
    );
    const general = `servicios_educativos/asistencia-clase-curso/${id}`;
    exigePago(await s.e.llamar('patch', general, { estado_asistencia: 'Falta' }, { usuario: s.coordinacion }));
    // Corregir quién vino sí se puede, también cuando a mitad de la lista no queda nadie.
    const { asistencia } = hecho(await coordina(marcas('Falta', 'Asistió')));
    expect(asistencia).toMatchObject({ vinieron: 1, no_vinieron: 1 });
    await s.contaOk(`liquidaciones/${pago.id ?? pago.id_pago_tutor}/anular`, { motivo: 'Error' });
    hecho(await coordina(marcas('Falta', 'Falta')));
  });

  it('ni al revés, si se pagó como dictada', async () => {
    for (const estado of ['Programada', 'Dictada'])
      await s.e.sql(`UPDATE servicios_educativos.clase_curso SET estado = $2 WHERE id_clase_curso = $1`, [
        clase,
        estado,
      ]);
    await s.reloj('2027-03-02T12:00:00');
    await s.contaOk('liquidaciones', { id_tutor: s.tutorAna, desde: '2027-03-01', hasta: '2027-03-02' });
    exigePago(await coordina(marcas('Asistió')));
    hecho(await coordina(marcas('Justificado')));
  });

  it('ni si se anota como pagada por otro lado justo mientras se corrige', async () => {
    const curso = await s.curso({ fecha_inicio: '2027-08-01', fecha_fin: '2027-09-30' });
    await s.matricular(curso, alumnos[0]);
    await s.reloj('2027-10-01T09:00:00');
    const clases = await ids(curso);
    expect(clases.length).toBeGreaterThan(7);
    for (clase of clases) {
      hecho(await coordina(marcas('Asistió')));
      const dos = await Promise.all([
        coordina(marcas('Falta')),
        s.conta('liquidaciones/cursos-pagados', { sesiones: [clase], motivo: 'Pagada con un ajuste' }),
      ]);
      // Gana una sola: o se corrige y ya no se paga, o se paga y ya no se corrige.
      expect(dos.map(({ status }) => status).sort()).toEqual([200, 409]);
    }
  });
});
