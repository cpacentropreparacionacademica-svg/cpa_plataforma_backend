import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { Calendario, crearCalendario, fallo, hecho } from './calendario';

jest.setTimeout(240000);

let s: Calendario;
beforeAll(async () => {
  s = await crearCalendario('repiten');
});
afterEach(async () => {
  // Cada prueba empieza el lunes 1 de marzo con la agenda libre.
  await s.e.sql(
    `UPDATE servicios_educativos.clase_curso SET estado = 'Cancelada' WHERE estado IN ('Programada', 'En curso')`,
  );
  await s.reloj('2027-03-01T08:00:00');
  const citas = await s.e.sql(
    `SELECT id_cita::text AS id, version_registro AS version FROM servicios_educativos.cita WHERE estado = 'PROGRAMADA'`,
  );
  for (const { id, version } of citas) {
    const cuerpo = { version, motivo: 'ERROR_AGENDA' };
    await s.e.ok('post', `agenda/citas/${id}/cancelar`, cuerpo, { usuario: s.coordinacion, clave: clave() });
  }
});
afterAll(() => s?.e.cerrar());

const MARTES = [{ dia: 'martes', desde: '08:00', hasta: '10:00' }];
const conRepeticion = (repeticion: Fila, mas: Fila = {}) => s.curso({ fecha_fin: undefined, repeticion, ...mas });
const DE_MARZO = ['2027-03-02', '2027-03-09', '2027-03-16', '2027-03-23', '2027-03-30'];
const ids = async (curso: string) => (await s.clases(curso)).map(({ id }) => id);
const crear = (cambios: Fila) =>
  s.reg(
    'curso',
    { curso: { nombre: clave() }, fecha_inicio: '2027-03-01', horario: MARTES, ...cambios },
    s.administracion,
  );

describe('Crear', () => {
  it('cada 2 semanas, tras N clases, en domingo y saltando un feriado', async () => {
    const curso = await conRepeticion(
      { cada_semanas: 2, termina: { tras: 4 } },
      { horario: [...MARTES, { dia: 'domingo', desde: '09:00', hasta: '11:00' }], sin_clases: ['2027-03-07'] },
    );
    expect(await s.fechas(curso)).toEqual(['2027-03-02', '2027-03-16', '2027-03-21', '2027-03-30']);
    const [primera] = await ids(curso);
    const ficha = await s.ficha(primera);
    expect(ficha).toMatchObject({ clase_numero: 1, clases_total: 4, momento: 'PROGRAMADA', aula: null });
    expect(ficha.repeticion).toEqual({
      dias: [...MARTES, { dia: 'domingo', desde: '09:00', hasta: '11:00' }],
      cada_semanas: 2,
      termina: { tras: 4 },
      sin_clases: ['2027-03-07'],
      texto: 'Cada 2 semanas: martes de 08:00 a 10:00; domingo de 09:00 a 11:00, 4 clases',
    });
    // La fecha de fin es la de la última clase: hasta ese día se puede matricular.
    const [{ fin }] = await s.e.sql(
      `SELECT fecha_fin::text AS fin FROM servicios_educativos.curso_version WHERE id_curso_version = $1`,
      [curso],
    );
    expect(fin).toBe('2027-03-30');
  });

  it('sin repetición queda como siempre: cada semana hasta su fecha', async () => {
    const curso = await s.curso();
    expect(await s.fechas(curso)).toEqual(DE_MARZO);
    const [{ id }] = await s.clases(curso);
    expect((await s.ficha(id)).repeticion).toMatchObject({ cada_semanas: 1, termina: { fecha: '2027-03-31' } });
  });

  it('dice en qué campo está lo que no puede ser', async () => {
    const con = async (repeticion: Fila, mas: Fila = {}) => fallo(await crear({ repeticion, ...mas }));
    expect(await con({ cada_semanas: 9, termina: { tras: 2 } })).toEqual([
      400,
      'DATO_INVALIDO',
      'repeticion.cada_semanas',
    ]);
    expect(await con({ cada_semanas: 1 })).toEqual([400, 'DATO_OBLIGATORIO', 'repeticion.termina']);
    expect(await con({ termina: { tras: 2, fecha: '2027-04-01' } })).toEqual([
      400,
      'DATO_INVALIDO',
      'repeticion.termina',
    ]);
    expect(await con({ termina: { fecha: '2027-02-01' } })).toEqual([
      422,
      'REGLA_NO_CUMPLIDA',
      'repeticion.termina.fecha',
    ]);
    expect(await con({ cada_semanas: 8, termina: { tras: 20 } })).toEqual([
      422,
      'REGLA_NO_CUMPLIDA',
      'repeticion.termina.tras',
    ]);
  });
});

describe('Cambiar', () => {
  it('solo esta: las demás y la repetición quedan igual', async () => {
    const curso = await s.curso();
    const [, segunda] = await ids(curso);
    const { total, sesion } = hecho(
      await s.mover(segunda, {
        alcance: 'ESTA',
        cambios: { fecha: '2027-03-11', hora_inicio: '09:00', hora_fin: '11:00' },
      }),
    );
    expect([total, sesion.fecha, sesion.hora_inicio, sesion.clase_numero]).toEqual([1, '2027-03-11', '09:00', 2]);
    expect(await s.fechas(curso)).toEqual(['2027-03-02', '2027-03-11', ...DE_MARZO.slice(2)]);
    expect(sesion.repeticion).toMatchObject({ dias: MARTES });
  });

  it('esta y las siguientes: corre los días y las horas, y la repetición las sigue', async () => {
    const curso = await s.curso();
    const [, , tercera] = await ids(curso);
    const { total, sesion } = hecho(
      await s.mover(tercera, {
        alcance: 'SIGUIENTES',
        cambios: { fecha: '2027-03-17', hora_fin: '11:00' },
        motivo: 'Pedido del tutor',
      }),
    );
    expect(total).toBe(3);
    expect(await s.fechas(curso)).toEqual(['2027-03-02', '2027-03-09', '2027-03-17', '2027-03-24', '2027-03-31']);
    expect(sesion.repeticion.dias).toEqual([{ dia: 'miercoles', desde: '08:00', hasta: '11:00' }]);
    const [{ detalle }] = await s.e.sql(
      `SELECT detalle FROM seguridad.auditoria WHERE tabla = 'servicios_educativos.clase_curso' AND registro = $1 AND detalle IS NOT NULL`,
      [tercera],
    );
    expect(detalle).toMatchObject({ motivo: 'Pedido del tutor', alcance: 'SIGUIENTES', clases: 3 });
  });

  it('todas: lo pasado, lo anotado y lo pagado no cambian', async () => {
    const curso = await s.curso();
    await s.matricular(curso, s.alumnos[0]);
    const [primera, segunda, tercera, cuarta] = await ids(curso);
    await s.reloj('2027-03-09T12:00:00');
    // La cuarta tiene asistencia anotada antes de tiempo; la segunda ya pasó sin asistencia.
    await s.e.sql(
      `INSERT INTO servicios_educativos.asistencia_clase_curso (id_clase_curso, id_estudiante, estado_asistencia) VALUES ($1, $2, 'Asistió')`,
      [cuarta, s.alumnos[0]],
    );
    const { total } = hecho(await s.mover(tercera, { alcance: 'TODAS', cambios: { id_tutor: s.tutorBeto } }));
    expect(total).toBe(2);
    expect((await s.clases(curso)).map(({ id_tutor }) => id_tutor)).toEqual([
      ...[s.tutorAna, s.tutorAna, s.tutorBeto, s.tutorAna, s.tutorBeto],
    ]);
    for (const id of [primera, segunda, cuarta]) {
      expect(fallo(await s.mover(id, { alcance: 'ESTA', cambios: { id_tutor: s.tutorBeto } }))).toEqual([
        ...[409, 'TRANSICION_NO_PERMITIDA'],
      ]);
      expect((await s.cancelar(id, { alcance: 'SIGUIENTES' })).status).toBe(409);
      expect((await s.ficha(id)).acciones).not.toContain('EDITAR');
    }
    // Pagada: ni con «todas» se toca.
    const [, , , , quinta] = await ids(curso);
    await s.e.sql(
      `INSERT INTO contabilidad.clase_curso_pagada_aparte (id_clase_curso, motivo, id_usuario_creador) VALUES ($1, 'Pagada con un ajuste', $2)`,
      [quinta, s.contador],
    );
    expect(hecho(await s.cancelar(tercera, { alcance: 'TODAS' })).canceladas).toBe(1);
    expect(await s.fechas(curso)).toEqual(['2027-03-02', '2027-03-09', '2027-03-23', '2027-03-30']);
  });

  it('un choque no guarda nada; revisar lo dice antes, y saltar esa fecha deja la clase donde estaba', async () => {
    const otro = await s.curso({
      horario: [{ dia: 'jueves', desde: '08:00', hasta: '10:00' }],
      repeticion: { termina: { tras: 1 } },
    });
    expect(await s.fechas(otro)).toEqual(['2027-03-04']);
    await s.crear({ fecha: '2027-03-18', hora_inicio: '09:00', hora_fin: '10:00', id_tutor: s.tutorAna });
    const curso = await s.curso();
    const [, segunda] = await ids(curso);
    const cuerpo = { alcance: 'SIGUIENTES', cambios: { fecha: '2027-03-11' } };
    const antes = await s.clases(curso);
    const revision = await s.e.ok(
      'post',
      `agenda/cursos/sesiones/${segunda}/revisar`,
      { version: 1, ...cuerpo },
      { usuario: s.coordinacion },
    );
    expect(revision).toMatchObject({ total: 4, choques: [{ fecha: '2027-03-18', tipo: 'TUTOR' }] });
    const choque = await s.mover(segunda, cuerpo);
    expect(fallo(choque)).toEqual([409, 'CHOQUE_DE_AGENDA']);
    expect(choque.body.error.choques).toHaveLength(1);
    expect(await s.clases(curso)).toEqual(antes);
    expect(hecho(await s.mover(segunda, { ...cuerpo, saltar: ['2027-03-18'] })).total).toBe(3);
    expect(await s.fechas(curso)).toEqual(['2027-03-02', '2027-03-11', '2027-03-16', '2027-03-25', '2027-04-01']);
    // Alargar después no se lleva por delante la que se dejó en su lugar.
    const alargar = {
      horario: [{ dia: 'jueves', desde: '08:00', hasta: '10:00' }],
      repeticion: { termina: { fecha: '2027-04-08' } },
    };
    expect(hecho(await s.repetir(curso, alargar))).toMatchObject({ creadas: 1, canceladas: 0 });
    expect((await s.fechas(curso)).slice(1, 3)).toEqual(['2027-03-11', '2027-03-16']);
    // Tampoco al pasado.
    expect(fallo(await s.mover(segunda, { cambios: { fecha: '2027-02-25' } }))).toEqual([409, 'CHOQUE_DE_AGENDA']);
  });

  it('correr una semana pasa cada clase por el lugar de la siguiente sin chocar consigo misma', async () => {
    const curso = await s.curso({ id_aula: s.aula });
    const [primera] = await ids(curso);
    hecho(await s.mover(primera, { alcance: 'TODAS', cambios: { fecha: '2027-03-09' } }));
    expect(await s.fechas(curso)).toEqual([...DE_MARZO.slice(1), '2027-04-06']);
  });

  it('avisa los feriados y los alumnos con otra clase, sin impedirlo', async () => {
    await s.e.sql(
      `INSERT INTO servicios_educativos.feriado (fecha, nombre) VALUES ('2027-03-10', 'Feriado de prueba')`,
    );
    const curso = await s.curso();
    await s.matricular(curso, s.alumnos[1]);
    await s.crear({
      fecha: '2027-03-10',
      hora_inicio: '08:00',
      hora_fin: '09:00',
      id_tutor: s.tutorBeto,
      alumnos: [s.alumnos[1]],
    });
    const [, segunda] = await ids(curso);
    const { avisos, choques } = await s.e.ok(
      'post',
      `agenda/cursos/sesiones/${segunda}/revisar`,
      { version: 1, alcance: 'ESTA', cambios: { fecha: '2027-03-10' } },
      { usuario: s.coordinacion },
    );
    expect(choques).toEqual([]);
    expect(avisos.map(({ tipo }: Fila) => tipo).sort()).toEqual(['ALUMNO_OCUPADO', 'FERIADO']);
    expect(JSON.stringify(avisos)).not.toContain(s.alumnos[1]);
  });

  it('versión vieja, doble envío y dos personas a la vez', async () => {
    const curso = await s.curso();
    const [, segunda, tercera] = await ids(curso);
    const envio = clave();
    const cuerpo = { version: 1, alcance: 'ESTA', cambios: { fecha: '2027-03-10' } };
    const dos = await Promise.all([
      s.mover(segunda, cuerpo, undefined, envio),
      s.mover(segunda, cuerpo, undefined, envio),
    ]);
    expect(dos.map(({ status }) => status)).toEqual([200, 200]);
    expect(dos[0].body.data).toEqual(dos[1].body.data);
    const vieja = await s.mover(segunda, { ...cuerpo, cambios: { fecha: '2027-03-11' } });
    expect(fallo(vieja)).toEqual([409, 'VERSION_DESACTUALIZADA', 'version']);
    expect(vieja.body.error.actual).toMatchObject({ id: segunda, fecha: '2027-03-10' });
    const juntas = await Promise.all([
      s.mover(tercera, { version: 1, cambios: { fecha: '2027-03-17' } }),
      s.mover(tercera, { version: 1, cambios: { fecha: '2027-03-18' } }, s.administracion),
    ]);
    expect(juntas.map(({ status }) => status).sort()).toEqual([200, 409]);
    const sinClave = await s.e.llamar('post', `agenda/cursos/sesiones/${tercera}/cambiar`, cuerpo, {
      usuario: s.coordinacion,
    });
    expect(sinClave.status).toBe(400);
  });
});

describe('Cancelar', () => {
  it('libera al tutor y al aula, y no se paga; el resto sigue', async () => {
    const curso = await s.curso({ id_aula: s.aula });
    const [, segunda] = await ids(curso);
    const { canceladas, sesion } = hecho(await s.cancelar(segunda));
    expect([canceladas, sesion.momento, sesion.clase_numero, sesion.clases_total]).toEqual([1, 'CANCELADA', null, 4]);
    expect(sesion.acciones).toEqual([]);
    await s.crear({
      fecha: '2027-03-09',
      hora_inicio: '08:00',
      hora_fin: '10:00',
      id_tutor: s.tutorAna,
      id_aula: s.aula,
    });
    await s.reloj('2027-03-10T08:00:00');
    expect(
      await s.e.sql(`SELECT 1 FROM contabilidad.v_pendientes_pago_tutor WHERE id_clase_curso = $1`, [segunda]),
    ).toEqual([]);
  });

  it('esta y las siguientes: el curso termina antes; todas: ya no admite matrículas', async () => {
    const curso = await s.curso();
    const [, , tercera] = await ids(curso);
    const { sesion } = hecho(await s.cancelar(tercera, { alcance: 'SIGUIENTES' }));
    expect(sesion.repeticion.termina).toEqual({ fecha: '2027-03-09' });
    const [primera] = await ids(curso);
    hecho(await s.cancelar(primera, { alcance: 'TODAS' }));
    const { body } = await s.reg('matricula', {
      id_curso_version: curso,
      id_estudiante: s.alumnos[2],
      cobro: { efectivo: '400' },
    });
    expect(body.error.code).toBe('CURSO_TERMINADO');
  });
});

describe('La clase que no se dio', () => {
  const pagos = (id: string) =>
    s.e.sql(`SELECT 1 FROM contabilidad.v_pendientes_pago_tutor WHERE id_clase_curso = $1`, [id]);
  const sinAsistencia = async (id: string) =>
    (await s.e.sql(`SELECT sin_asistencia FROM servicios_educativos.v_sesion_curso WHERE id_clase_curso = $1`, [id]))[0]
      .sin_asistencia;
  const poner = (id: string, estado: string) =>
    s.e.sql(`UPDATE servicios_educativos.clase_curso SET estado = $2 WHERE id_clase_curso = $1`, [id, estado]);

  it('coordinación la cancela en curso o ya pasada, solo esa y con motivo', async () => {
    const curso = await s.curso();
    const [primera, segunda, tercera] = await ids(curso);
    await s.reloj('2027-03-09T08:30:00');
    await poner(segunda, 'En curso');
    expect(await sinAsistencia(primera)).toBe(true);
    for (const id of [primera, segunda]) {
      expect((await s.ficha(id)).acciones).toEqual(['CANCELAR']);
      for (const alcance of ['SIGUIENTES', 'TODAS']) {
        expect(fallo(await s.cancelar(id, { alcance }))).toEqual([409, 'TRANSICION_NO_PERMITIDA']);
      }
      expect((await s.mover(id, { cambios: { fecha: '2027-03-10' } })).status).toBe(409);
      expect((await s.cancelar(id, { motivo: '' })).status).toBe(400);
      expect((await s.cancelar(id, {}, s.ana)).status).toBe(403);
      const { canceladas, sesion } = hecho(await s.cancelar(id, { motivo: 'El tutor no llegó' }));
      expect([canceladas, sesion.momento, sesion.acciones]).toEqual([1, 'CANCELADA', []]);
      expect([await pagos(id), await sinAsistencia(id)]).toEqual([[], false]);
      await s.estable(curso);
    }
    expect(await s.fechas(curso)).toEqual(DE_MARZO.slice(2));
    expect((await s.ficha(tercera)).acciones).toEqual(['EDITAR', 'CANCELAR']);
  });

  it('con asistencia, dictada o pagada no; y el tutor no ve la acción', async () => {
    const curso = await s.curso();
    await s.matricular(curso, s.alumnos[3]);
    const [primera, segunda, tercera] = await ids(curso);
    await s.reloj('2027-03-16T12:00:00');
    expect((await s.ficha(tercera)).acciones).toEqual(['ASISTENCIA', 'CANCELAR']);
    const delTutor = await s.e.ok('get', `tutor/cursos/sesiones/${tercera}`, undefined, { usuario: s.ana });
    expect(delTutor.acciones).toEqual(['ASISTENCIA']);
    await s.e.sql(
      `INSERT INTO servicios_educativos.asistencia_clase_curso (id_clase_curso, id_estudiante, estado_asistencia) VALUES ($1, $2, 'Falta')`,
      [primera, s.alumnos[3]],
    );
    await poner(segunda, 'Dictada');
    await s.e.sql(
      `INSERT INTO contabilidad.clase_curso_pagada_aparte (id_clase_curso, motivo, id_usuario_creador) VALUES ($1, 'Pagada con un ajuste', $2)`,
      [tercera, s.contador],
    );
    for (const id of [primera, segunda, tercera]) {
      expect((await s.ficha(id)).acciones).not.toContain('CANCELAR');
      expect(fallo(await s.cancelar(id))).toEqual([409, 'TRANSICION_NO_PERMITIDA']);
    }
    await poner(segunda, 'Cancelada');
  });

  it('una cancelada no pasa a dictada sin volver a programarla', async () => {
    const curso = await s.curso();
    const [primera] = await ids(curso);
    await s.reloj('2027-03-16T12:00:00');
    hecho(await s.cancelar(primera));
    const guardar = (estado: string) =>
      s.e.llamar('patch', `servicios_educativos/clase-curso/${primera}`, { estado }, { usuario: s.coordinacion });
    expect(fallo(await guardar('Dictada'))).toEqual([409, 'TRANSICION_NO_PERMITIDA']);
    expect(await pagos(primera)).toEqual([]);
    hecho(await guardar('Programada'));
    hecho(await guardar('Dictada'));
    expect(await pagos(primera)).toHaveLength(1);
    await poner(primera, 'Cancelada');
  });

  it('cancelar y anotar a la vez: vale uno solo', async () => {
    const curso = await s.curso();
    await s.matricular(curso, s.alumnos[0]);
    await s.reloj('2027-03-30T12:00:00');
    for (const id of await ids(curso)) {
      const version = (await s.ficha(id)).version;
      const marca = { asistencias: [{ id_estudiante: s.alumnos[0], estado_asistencia: 'Asistió' }] };
      const dos = await Promise.all([
        s.cancelar(id, { version }),
        s.e.llamar('put', `agenda/cursos/sesiones/${id}/asistencia`, marca, { usuario: s.coordinacion }),
      ]);
      expect(dos.map(({ status }) => status).sort()).toEqual([200, 409]);
    }
  });

  it('una que quedó «En curso» y se movió a más adelante no rompe nada', async () => {
    const curso = await s.curso();
    const [primera, segunda] = await ids(curso);
    await s.reloj('2027-03-02T08:30:00');
    await poner(primera, 'En curso');
    hecho(await s.pantalla('patch', { fecha: '2027-03-11' }, primera));
    expect(await s.ficha(primera)).toMatchObject({ momento: 'PROGRAMADA', estado: 'En curso', acciones: ['CANCELAR'] });
    await s.estable(curso);
    hecho(await s.mover(segunda, { alcance: 'TODAS', cambios: { fecha: '2027-03-10' } }));
    await s.estable(curso);
    expect(await s.fechas(curso)).toContain('2027-03-11');
    hecho(await s.cancelar(primera));
    await s.estable(curso);
  });
});

describe('Cambiar la repetición', () => {
  it('alargar conserva lo que hay, lo cancelado y lo que se movió solo', async () => {
    const curso = await s.curso();
    const [, segunda, tercera] = await ids(curso);
    hecho(await s.mover(segunda, { cambios: { fecha: '2027-03-12' } }));
    hecho(await s.cancelar(tercera));
    const cuerpo = { horario: MARTES, repeticion: { termina: { fecha: '2027-04-13' } } };
    const previa = await s.e.ok(
      'post',
      `agenda/cursos/${curso}/repeticion/revisar`,
      { version: await s.version(curso), ...cuerpo },
      { usuario: s.coordinacion },
    );
    expect(previa).toMatchObject({ creadas: 2, cambiadas: 0, canceladas: 0, conservadas: 4, choques: [] });
    expect(await s.fechas(curso)).toHaveLength(4);
    expect(hecho(await s.repetir(curso, cuerpo))).toMatchObject({ creadas: 2, canceladas: 0, conservadas: 4 });
    expect(await s.fechas(curso)).toEqual([
      '2027-03-02',
      '2027-03-12',
      '2027-03-23',
      '2027-03-30',
      '2027-04-06',
      '2027-04-13',
    ]);
    expect((await s.clases(curso)).pop()).toMatchObject({ id_tutor: s.tutorAna, modalidad: 'Presencial' });
  });

  it('cambiar los días o la hora solo toca lo que falta; tras N cuenta las dadas', async () => {
    const curso = await s.curso();
    await s.reloj('2027-03-09T12:00:00');
    const deTarde = [{ dia: 'martes', desde: '14:00', hasta: '16:00' }];
    // Hoy martes ya hubo clase: la de la tarde no se agrega.
    expect(hecho(await s.repetir(curso, { horario: deTarde, repeticion: { termina: { tras: 4 } } }))).toMatchObject({
      ...{ creadas: 0, cambiadas: 2, canceladas: 1, conservadas: 0 },
    });
    expect((await s.clases(curso)).filter(({ viva }) => viva).map(({ fecha, desde }) => `${fecha} ${desde}`)).toEqual([
      ...['2027-03-02 08:00', '2027-03-09 08:00', '2027-03-16 14:00', '2027-03-23 14:00'],
    ]);
    const jueves = [{ dia: 'jueves', desde: '08:00', hasta: '10:00' }];
    expect(
      hecho(await s.repetir(curso, { horario: jueves, repeticion: { cada_semanas: 2, termina: { tras: 4 } } })),
    ).toMatchObject({
      ...{ creadas: 2, canceladas: 2 },
    });
    expect(await s.fechas(curso)).toEqual(['2027-03-02', '2027-03-09', '2027-03-18', '2027-04-01']);
    expect(fallo(await s.repetir(curso, { horario: jueves, repeticion: { termina: { tras: 1 } } }))).toEqual([
      ...[422, 'REGLA_NO_CUMPLIDA', 'repeticion.termina.tras'],
    ]);
  });

  it('con un choque no guarda nada, y dos a la vez no se pisan', async () => {
    const curso = await s.curso();
    await s.crear({ fecha: '2027-04-06', hora_inicio: '08:00', hora_fin: '09:00', id_tutor: s.tutorAna });
    const cuerpo = { horario: MARTES, repeticion: { termina: { fecha: '2027-04-13' } } };
    expect(fallo(await s.repetir(curso, cuerpo))).toEqual([409, 'CHOQUE_DE_AGENDA']);
    expect(await s.fechas(curso)).toEqual(DE_MARZO);
    const libre = { ...cuerpo, sin_clases: ['2027-04-06'], version: await s.version(curso) };
    const dos = await Promise.all([s.repetir(curso, libre), s.repetir(curso, libre, s.administracion)]);
    expect(dos.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await s.fechas(curso)).toEqual([...DE_MARZO, '2027-04-13']);
  });

  it('correr un curso cada 2 semanas y alargarlo respeta sus semanas', async () => {
    const curso = await conRepeticion({ cada_semanas: 2, termina: { tras: 3 } });
    const [primera] = await ids(curso);
    hecho(await s.mover(primera, { alcance: 'TODAS', cambios: { fecha: '2027-03-10' } }));
    expect(await s.fechas(curso)).toEqual(['2027-03-10', '2027-03-24', '2027-04-07']);
    const { repeticion } = await s.ficha(primera);
    const { creadas, conservadas } = hecho(
      await s.repetir(curso, { horario: repeticion.dias, repeticion: { cada_semanas: 2, termina: { tras: 4 } } }),
    );
    expect([creadas, conservadas]).toEqual([1, 3]);
    expect((await s.fechas(curso)).pop()).toBe('2027-04-21');
  });
});
