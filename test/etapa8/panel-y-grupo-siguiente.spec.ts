import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave } from '../etapa3/agenda';
import { Calendario, crearCalendario, fallo, hecho } from './calendario';

jest.setTimeout(240000);

let s: Calendario;
let cajero: number;
let curso: string;
let sesion: string;
let conDeuda: string;
beforeAll(async () => {
  s = await crearCalendario('panel');
  cajero = await crearUsuario(s.e, ['CAJERO']);
  curso = await s.curso();
  sesion = (await s.clases(curso))[0].id;
  await s.matricular(curso, s.alumnos[0], { efectivo: '400' });
  conDeuda = (await s.matricular(curso, s.alumnos[1], { efectivo: '150', debe: '250' })).id_inscripcion;
  await s.matricular(curso, s.alumnos[2], { efectivo: '400' });
});
afterAll(() => s?.e.cerrar());

const enCalendario = async (puerta: 'agenda' | 'tutor', usuario: number) => {
  const { cursos } = await s.e.ok('get', `${puerta}/agenda?desde=2027-03-01&hasta=2027-03-31`, undefined, { usuario });
  return cursos.find(({ id }: Fila) => id === sesion);
};
const marcar = (estados: string[]) => ({
  asistencias: estados.map((estado_asistencia, i) => ({ id_estudiante: s.alumnos[i], estado_asistencia })),
});
const anotar = (cuerpo: Fila, usuario = s.coordinacion) =>
  s.e.llamar('put', `agenda/cursos/sesiones/${sesion}/asistencia`, cuerpo, { usuario });

it('el momento sale de la hora, sin que nadie inicie la clase', async () => {
  const ver = async (hora: string) => {
    await s.reloj(`2027-03-02T${hora}`);
    return (await enCalendario('agenda', s.coordinacion)).momento;
  };
  expect([await ver('07:59:59'), await ver('08:00:00'), await ver('09:59:59'), await ver('10:00:00')]).toEqual([
    ...['PROGRAMADA', 'EN_CURSO', 'EN_CURSO', 'TERMINADA'],
  ]);
});

it('cuenta quién vino, quién no y quién falta marcar; nadie queda presente solo', async () => {
  await s.reloj('2027-03-02T08:05:00');
  const cuenta = ({ inscritos, vinieron, no_vinieron, sin_marcar }: Fila) => [
    inscritos,
    vinieron,
    no_vinieron,
    sin_marcar,
  ];
  expect(cuenta(await enCalendario('tutor', s.ana))).toEqual([3, 0, 0, 3]);
  expect((await enCalendario('tutor', s.ana)).acciones).toEqual(['ASISTENCIA']);
  const { cursor } = await s.e.ok('get', 'agenda/agenda?desde=2027-03-01&hasta=2027-03-31', undefined, {
    usuario: s.coordinacion,
  });
  const version = (await s.ficha(sesion)).version;

  await s.e.ok('put', `tutor/clases-curso/${sesion}/asistencia`, marcar(['Tardanza', 'Justificado']), {
    usuario: s.ana,
  });
  expect(cuenta(await enCalendario('agenda', s.coordinacion))).toEqual([3, 1, 1, 1]);
  const cambios = await s.e.ok(
    'get',
    `agenda/agenda/cambios?cursor=${cursor}&desde=2027-03-01&hasta=2027-03-31`,
    undefined,
    {
      usuario: s.coordinacion,
    },
  );
  expect(cambios.recargar).toBe(true);

  // Coordinación corrige otro día; el futuro no se anota.
  await s.reloj('2027-03-05T08:00:00');
  const ficha = hecho(await anotar(marcar(['Asistió', 'En línea', 'Falta'])));
  expect(ficha.asistencia).toEqual({ inscritos: 3, vinieron: 2, no_vinieron: 1, sin_marcar: 0, tomada: true });
  expect(ficha.version).toBe(version);
  expect(ficha.alumnos.map(({ estado_asistencia }: Fila) => estado_asistencia).sort()).toEqual([
    'Asistió',
    'En línea',
    'Falta',
  ]);
  const futura = (await s.clases(curso))[2].id;
  const respuesta = await s.e.llamar('put', `agenda/cursos/sesiones/${futura}/asistencia`, marcar(['Asistió']), {
    usuario: s.coordinacion,
  });
  expect(fallo(respuesta)).toEqual([409, 'CLASE_FUERA_DE_FECHA']);
  const ajeno = { asistencias: [{ id_estudiante: s.alumnos[3], estado_asistencia: 'Asistió' }] };
  expect((await anotar(ajeno)).status).toBe(404);
});

it('una lista vieja no pisa lo que marcó otra persona', async () => {
  await s.reloj('2027-03-02T09:00:00');
  const estados = async () =>
    Object.fromEntries((await s.ficha(sesion)).alumnos.map((a: Fila) => [a.id_estudiante, a.estado_asistencia]));
  const poner = async (...valores: Array<string | null>) => {
    await s.e.sql(`DELETE FROM servicios_educativos.asistencia_clase_curso WHERE id_clase_curso = $1`, [sesion]);
    for (const [i, valor] of valores.entries()) {
      if (valor) hecho(await anotar({ asistencias: [{ id_estudiante: s.alumnos[i], estado_asistencia: valor }] }));
    }
  };
  const fila = (i: number, estado_asistencia: string, antes?: string | null) => ({
    ...{ id_estudiante: s.alumnos[i], estado_asistencia, ...(antes !== undefined && { antes }) },
  });
  const comoTutor = (...asistencias: Fila[]) =>
    s.e.llamar('put', `tutor/clases-curso/${sesion}/asistencia`, { asistencias }, { usuario: s.ana });
  const comoCoordinacion = (...asistencias: Fila[]) => anotar({ asistencias });

  for (const enviar of [comoTutor, comoCoordinacion]) {
    await poner('Falta', null, null);
    // «Los demás vinieron» con la lista de antes: no se guarda ninguna.
    const vieja = await enviar(fila(1, 'Asistió', null), fila(0, 'Asistió', null));
    expect(fallo(vieja)).toEqual([409, 'ASISTENCIA_CAMBIO', 'asistencias']);
    expect(vieja.body.message).toBe('Otra persona marcó la asistencia. Revisa la lista.');
    expect(vieja.body.error.alumnos).toHaveLength(3);
    expect(vieja.body.error.alumnos).toContainEqual({
      ...{ id_estudiante: s.alumnos[0], nombre: expect.any(String), estado_asistencia: 'Falta', observaciones: null },
    });
    expect(await estados()).toEqual({ [s.alumnos[0]]: 'Falta', [s.alumnos[1]]: null, [s.alumnos[2]]: null });
    // Lo mismo que ya está guardado no es conflicto, y sabiendo lo que había se puede corregir.
    hecho(await enviar(fila(0, 'Falta', null), fila(1, 'Asistió', null)));
    hecho(await enviar(fila(0, 'Tardanza', 'Falta')));
    // Sin `antes`, como la pantalla que ya está en uso.
    hecho(await enviar(fila(0, 'Asistió')));
    expect(await estados()).toEqual({ [s.alumnos[0]]: 'Asistió', [s.alumnos[1]]: 'Asistió', [s.alumnos[2]]: null });
    // Sin nota en el envío se queda la que había; vacía, se borra.
    const nota = async (...observaciones: string[]) => {
      hecho(await enviar({ ...fila(0, 'Tardanza'), ...(observaciones.length && { observaciones: observaciones[0] }) }));
      return (await s.ficha(sesion)).alumnos.find((a: Fila) => a.id_estudiante === s.alumnos[0]).observaciones || null;
    };
    expect([await nota('Avisó'), await nota(), await nota('')]).toEqual(['Avisó', 'Avisó', null]);
    expect((await enviar(fila(0, 'Asistió', 'Vino'))).status).toBe(400);
  }

  // A la vez: gana una entera y la otra se entera.
  for (let vez = 0; vez < 8; vez += 1) {
    await poner(null, null, null);
    const dos = await Promise.all([
      comoTutor(...[0, 1, 2].map((i) => fila(i, 'Asistió', null))),
      comoCoordinacion(...[2, 1, 0].map((i) => fila(i, 'Falta', null))),
    ]);
    expect(dos.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(new Set(Object.values(await estados())).size).toBe(1);
  }
  await poner(null, null, null);
});

it('quién debe lo ve coordinación, no el tutor', async () => {
  const deudas = async () =>
    Object.fromEntries((await s.ficha(sesion)).alumnos.map(({ id_estudiante, debe }: Fila) => [id_estudiante, debe]));
  const esperado: Fila = { [s.alumnos[0]]: null, [s.alumnos[1]]: '250.00', [s.alumnos[2]]: null };
  expect(await deudas()).toEqual(esperado);
  // Lo mismo después de que contabilidad confirma, y con un matriculado al que nunca se le cobró.
  hecho(await s.confirmar(await s.dc(conDeuda)));
  expect(await deudas()).toEqual(esperado);
  // Lo que paga después también cuenta.
  await s.contaOk(`deudas/${s.alumnos[1]}/cobros`, { efectivo: '100.00' });
  esperado[s.alumnos[1]] = '150.00';
  await s.e.sql(
    `INSERT INTO servicios_educativos.inscripcion_curso (id_curso_version, id_estudiante) VALUES ($1, $2)`,
    [...[curso, s.alumnos[3]]],
  );
  expect(await deudas()).toEqual({ ...esperado, [s.alumnos[3]]: '400.00' });

  const delTutor = await s.e.ok('get', `tutor/cursos/sesiones/${sesion}`, undefined, { usuario: s.ana });
  expect(delTutor.alumnos).toHaveLength(4);
  expect(JSON.stringify(delTutor)).not.toContain('debe');
});

it('cada quien por su puerta: tutor ajeno, cajero y tutor dueño', async () => {
  const pedir = async (ruta: string, usuario: number) => (await s.e.llamar('get', ruta, undefined, { usuario })).status;
  expect(await pedir(`tutor/cursos/sesiones/${sesion}`, s.beto)).toBe(404);
  expect(await enCalendario('tutor', s.beto)).toBeUndefined();
  const abierta = (await s.clases(curso))[3].id;
  for (const usuario of [cajero, s.ana, s.contador]) {
    if (usuario !== s.contador) expect(await pedir(`agenda/cursos/sesiones/${sesion}`, usuario)).toBe(403);
    expect((await s.mover(abierta, { cambios: { fecha: '2027-03-24' } }, usuario)).status).toBe(403);
    expect((await s.cancelar(abierta, {}, usuario)).status).toBe(403);
    expect((await s.repetir(curso, {}, usuario)).status).toBe(403);
    expect((await anotar(marcar(['Asistió']), usuario)).status).toBe(403);
  }
  expect(await pedir('agenda/cursos/por-terminar', cajero)).toBe(403);
  expect((await s.ficha(abierta, s.contador)).acciones).toEqual([]);
  expect(await pedir('agenda/cursos/sesiones/999999', s.coordinacion)).toBe(404);
  expect(await pedir('agenda/cursos/sesiones/x', s.coordinacion)).toBe(404);
});

describe('El grupo siguiente', () => {
  const porTerminar = async (): Promise<Fila[]> =>
    (await s.e.ok('get', 'agenda/cursos/por-terminar', undefined, { usuario: s.coordinacion })) as Fila[];

  it('se propone una semana antes, armado, y se abre una sola vez', async () => {
    await s.reloj('2027-03-22T08:00:00');
    expect(await porTerminar()).toEqual([]);
    await s.reloj('2027-03-23T08:00:00');
    const [uno, ...resto] = await porTerminar();
    expect(resto).toEqual([]);
    expect(uno).toMatchObject({ id_curso_version: curso, termina: '2027-03-30', inscritos: 4 });
    expect(uno.propuesta).toMatchObject({
      ...{ fecha_inicio: '2027-04-06', id_tutor: s.tutorAna, precio: '400.00', repite_a: curso },
      repeticion: { cada_semanas: 1, termina: { fecha: '2027-05-06' } },
    });
    const dos = await Promise.all([
      s.reg('curso', uno.propuesta),
      s.reg('curso', { ...uno.propuesta, id_tutor: s.tutorBeto }, s.administracion),
    ]);
    expect(dos.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(fallo(dos.find(({ status }) => status === 409)!)).toEqual([409, 'YA_EXISTE', 'repite_a']);
    const nuevo = dos.find(({ status }) => status === 201)!.body.data;
    expect(await s.fechas(nuevo.id_curso_version)).toEqual([
      '2027-04-06',
      '2027-04-13',
      '2027-04-20',
      '2027-04-27',
      '2027-05-04',
    ]);
    expect(await porTerminar()).toEqual([]);
  });

  it('descartado no se vuelve a proponer; pasadas dos semanas tampoco', async () => {
    const otro = await s.curso({ id_tutor: s.tutorBeto, fecha_inicio: '2027-03-22' });
    expect((await porTerminar()).map(({ id_curso_version }) => id_curso_version)).toEqual([otro]);
    await s.reloj('2027-04-13T08:00:00');
    const [{ propuesta }] = await porTerminar();
    expect(propuesta.fecha_inicio).toBe('2027-04-20');
    await s.reloj('2027-04-14T08:00:00');
    expect(await porTerminar()).toEqual([]);
    await s.reloj('2027-04-13T08:00:00');
    const envio = clave();
    for (let i = 0; i < 2; i += 1) {
      await s.e.ok('post', `agenda/cursos/${otro}/no-repetir`, {}, { usuario: s.coordinacion, clave: envio });
    }
    expect(await porTerminar()).toEqual([]);
  });
});

it('la migración da lo mismo al correr dos veces, y lo de antes sigue siendo cada semana', async () => {
  const { readFileSync } = await import('fs');
  const sql = readFileSync('docs/db/migrations/103_cursos_que_se_repiten.sql', 'utf8');
  const foto = () =>
    s.e.sql(`SELECT md5(string_agg(cv::text, ',' ORDER BY id_curso_version)) AS cursos,
      (SELECT md5(string_agg(cc::text, ',' ORDER BY id_clase_curso)) FROM servicios_educativos.clase_curso cc) AS clases
      FROM servicios_educativos.curso_version cv`);
  const antes = await foto();
  await s.e.db.transaction((manager) => manager.query(sql));
  expect(await foto()).toEqual(antes);
  // Como lo guarda la versión anterior de la API, sin nombrar nada nuevo.
  const [{ id }] = await s.e.sql(
    `INSERT INTO servicios_educativos.curso_version (id_producto_educativo, nombre_version, fecha_inicio, fecha_fin)
     SELECT id_producto_educativo, 'De antes', '2027-03-01', '2027-03-31' FROM servicios_educativos.producto_educativo LIMIT 1
     RETURNING id_curso_version AS id`,
  );
  const [fila] = await s.e.sql(
    `SELECT cada_semanas, termina_tras, sin_clases::text FROM servicios_educativos.curso_version WHERE id_curso_version = $1`,
    [id],
  );
  expect(fila).toEqual({ cada_semanas: 1, termina_tras: null, sin_clases: '{}' });
});
