import type { Fila } from '../etapa1/entorno';
import { crearFichaTutor, crearUsuario } from '../etapa2/personas';
import { clave } from '../etapa3/agenda';
import { Avisos, crearAvisos } from './escenario';
import { navegador } from './equipos';

jest.setTimeout(300000);

let s: Avisos;
beforeAll(async () => {
  s = await crearAvisos('cambio_de_tutor');
});
afterAll(() => s?.e.cerrar());
beforeEach(async () => {
  await s.limpiar();
  await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion CASCADE`);
  await s.e.sql(`DELETE FROM servicios_educativos.clase_por_hora`);
  await s.reloj('2027-03-01T08:00:00');
});

const coord = () => ({ usuario: s.coordinacion, clave: clave() });
const ver = (id: string) => s.e.ok('get', `agenda/citas/${id}`, undefined, coord());
const avisos = async (usuario: number) =>
  (await s.bandeja(usuario)).data.map(({ tipo, titulo, texto, enlace }) => ({ tipo, titulo, texto, enlace })).reverse();

describe('clase particular que se repite', () => {
  let citas: Fila[];
  beforeEach(async () => {
    const pedido = s.cita({ repeticion: { dias: [1], termina: { tras: 4 } } });
    ({ citas } = await s.e.ok('post', 'agenda/citas', pedido, coord()));
    await s.limpiar();
  });
  const pasar = (cita: Fila, mas: Fila = {}, cambios: Fila = {}, opciones = coord()) =>
    s.e.llamar(
      'patch',
      `agenda/citas/${cita.id_cita}`,
      { version: cita.version, ...mas, cambios: { id_tutor: s.tutorBeto, ...cambios } },
      opciones,
    );
  const tutores = async () =>
    (await Promise.all(citas.map(({ id_cita }) => ver(id_cita)))).map(({ tutor }) =>
      tutor.id === s.tutorBeto ? 'beto' : 'ana',
    );

  it.each([
    ['ESTA', ['ana', 'beto', 'ana', 'ana']],
    ['SIGUIENTES', ['ana', 'beto', 'beto', 'beto']],
    ['TODAS', ['beto', 'beto', 'beto', 'beto']],
  ])('%s', async (alcance, esperado) => {
    const previa = { id_cita: citas[1].id_cita, alcance, id_tutor: s.tutorBeto };
    const cuantas = esperado.filter((uno) => uno === 'beto').length;
    expect(await s.e.ok('post', 'agenda/citas/revisar', previa, coord())).toMatchObject({
      ...{ total_clases: cuantas, choques: [] },
    });
    const { status } = await pasar(citas[1], { alcance });
    expect(status).toBe(200);
    expect(await tutores()).toEqual(esperado);
    expect(await s.tipos(s.ana)).toEqual(['CLASE_QUITADA']);
    expect(await s.tipos(s.beto)).toEqual(['CLASE_ASIGNADA']);
  });

  it('sin decir el alcance, como una web anterior, cambia solo esa', async () => {
    expect((await pasar(citas[1])).status).toBe(200);
    expect(await tutores()).toEqual(['ana', 'beto', 'ana', 'ana']);
  });

  it('una clase ya dada o que ya empezó no cambia', async () => {
    await s.reloj('2027-03-01T15:00:00');
    await s.actuar('tutor', citas[0], 'iniciar', { version: citas[0].version });
    await s.reloj('2027-03-02T08:00:00');
    expect((await pasar(citas[2], { alcance: 'TODAS' })).status).toBe(200);
    expect(await tutores()).toEqual(['ana', 'beto', 'beto', 'beto']);
  });

  it('si el nuevo está ocupado un día: lo dice antes, no guarda nada, y se puede saltar ese día', async () => {
    const ocupada = { fecha: '2027-03-15', id_tutor: s.tutorBeto, id_aula: s.aula2, alumnos: [s.alumnos[1]] };
    await s.crear(ocupada);
    const previa = { id_cita: citas[0].id_cita, alcance: 'TODAS', id_tutor: s.tutorBeto };
    const revisar = (mas: Fila = {}) => s.e.ok('post', 'agenda/citas/revisar', { ...previa, ...mas }, coord());
    expect((await revisar()).choques).toMatchObject([{ fecha: '2027-03-15', tipo: 'TUTOR' }]);
    const { status, body } = await pasar(citas[0], { alcance: 'TODAS' });
    expect([status, body.error.choques.map(({ fecha }: Fila) => fecha)]).toEqual([409, ['2027-03-15']]);
    expect(await tutores()).toEqual(['ana', 'ana', 'ana', 'ana']);
    expect([await s.tipos(s.ana), await s.tipos(s.beto)]).toEqual([[], []]);

    const saltar = ['2027-03-15'];
    expect(await revisar({ saltar })).toMatchObject({ choques: [], total_clases: 3 });
    expect((await pasar(citas[0], { alcance: 'TODAS', saltar })).status).toBe(200);
    expect(await tutores()).toEqual(['beto', 'beto', 'ana', 'beto']);
  });

  it('saltarlas todas no es un cambio', async () => {
    const { status, body } = await pasar(citas[0], { saltar: ['2027-03-01'] });
    expect([status, body.error.code, body.error.field]).toEqual([422, 'REGLA_NO_CUMPLIDA', 'saltar']);
  });

  it('el aviso dice cuáles, sin nombrar alumnos ni importes', async () => {
    await pasar(citas[1], { alcance: 'SIGUIENTES' });
    const [{ nombre }] = await s.e.sql(`SELECT nombre FROM servicios_educativos.materia_tree WHERE id_tree = $1`, [
      s.materia,
    ]);
    expect(await avisos(s.beto)).toEqual([
      {
        ...{ tipo: 'CLASE_ASIGNADA', titulo: 'Tienes 3 clases nuevas', enlace: '/calendario?fecha=2027-03-08' },
        texto: `${nombre}, del 08/03 al 22/03. La primera, a las 15:00.`,
      },
    ]);
    expect(await avisos(s.ana)).toEqual([
      {
        ...{ tipo: 'CLASE_QUITADA', titulo: '3 clases ya no son tuyas', enlace: '/calendario?fecha=2027-03-08' },
        texto: `${nombre}, del 08/03 al 22/03. Las dará otro tutor.`,
      },
    ]);
  });

  it('llega una vez al teléfono de cada uno', async () => {
    await s.sesion(s.beto, 'equipo-beto');
    expect((await s.registrar(s.beto, navegador().alta)).status).toBeLessThan(300);
    await pasar(citas[1]);
    await s.a('2027-03-01T08:01:00');
    await s.a('2027-03-01T08:02:00');
    expect(s.salidas).toHaveLength(1);
  });

  it('dos veces el mismo envío, o dos personas a la vez: cambia y avisa una sola vez', async () => {
    const distintas = await Promise.all([1, 2, 3].map(() => pasar(citas[1], { alcance: 'TODAS' })));
    expect(distintas.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
    await s.limpiar();
    // Ahora vuelven a Ana, con el mismo envío repetido.
    const opciones = coord();
    const actual = await ver(citas[1].id_cita);
    const iguales = await Promise.all(
      [1, 2, 3].map(() => pasar(actual, { alcance: 'TODAS' }, { id_tutor: s.tutorAna }, opciones)),
    );
    expect(iguales.some(({ status }) => status === 200)).toBe(true);
    expect(await tutores()).toEqual(['ana', 'ana', 'ana', 'ana']);
    expect([await s.tipos(s.beto), await s.tipos(s.ana)]).toEqual([['CLASE_QUITADA'], ['CLASE_ASIGNADA']]);
  });

  it('deshacer y reprogramar con otro tutor también avisan; mover la hora, a quien la tiene', async () => {
    const { body } = await pasar(citas[1]);
    await s.limpiar();
    await s.e.ok('post', `agenda/operaciones/${body.data.operacion.id}/deshacer`, {}, coord());
    expect([await s.tipos(s.ana), await s.tipos(s.beto)]).toEqual([['CLASE_ASIGNADA'], ['CLASE_QUITADA']]);

    await s.limpiar();
    const { version } = await ver(citas[1].id_cita);
    await s.e.ok(
      'post',
      `agenda/citas/${citas[1].id_cita}/reprogramar`,
      {
        ...{ version, motivo: 'Viaje', fecha: '2027-03-09', hora_inicio: '10:00', hora_fin: '11:30' },
        id_tutor: s.tutorBeto,
      },
      coord(),
    );
    expect([await s.tipos(s.ana), await s.tipos(s.beto)]).toEqual([['CLASE_QUITADA'], ['CLASE_ASIGNADA']]);

    await s.limpiar();
    await s.e.ok(
      'patch',
      `agenda/citas/${citas[2].id_cita}`,
      { version: citas[2].version, cambios: { hora_inicio: '16:00', hora_fin: '17:30' } },
      coord(),
    );
    expect([await s.tipos(s.ana), await s.tipos(s.beto)]).toEqual([['CLASE_MOVIDA'], []]);
  });

  it('ya empezada, se avisa a los dos y no se repite que empieza', async () => {
    await s.reloj('2027-03-01T15:00:30');
    expect((await pasar(citas[0])).status).toBe(200);
    await s.a('2027-03-01T15:01:00');
    expect([await s.tipos(s.ana), await s.tipos(s.beto)]).toEqual([['CLASE_QUITADA'], ['CLASE_ASIGNADA']]);
    expect((await avisos(s.beto))[0]).toMatchObject({
      ...{ enlace: `/calendario?cita=${citas[0].id_cita}` },
      texto: expect.stringMatching(/ a las 15:00\. Ya empezó\.$/),
    });
  });

  it('a quien hace el cambio no se le avisa', async () => {
    const ambos = await crearUsuario(s.e, ['TUTOR_DOCENTE', 'COORDINADOR_ACADEMICO']);
    const ficha = String(await crearFichaTutor(s.e, ambos));
    expect((await pasar(citas[1], {}, { id_tutor: ficha }, { usuario: ambos, clave: clave() })).status).toBe(200);
    expect([await s.tipos(ambos), await s.tipos(s.ana)]).toEqual([[], ['CLASE_QUITADA']]);
  });
});

describe('curso', () => {
  let curso: string;
  const clases = () =>
    s.e.sql(
      `SELECT id_clase_curso::text AS id, fecha::text, version_registro AS version, id_tutor::text AS tutor
         FROM servicios_educativos.clase_curso WHERE id_curso_version = $1 ORDER BY fecha`,
      [curso],
    );
  const tutores = async () => (await clases()).map(({ tutor }) => (tutor === s.tutorBeto ? 'beto' : 'ana'));
  const pasar = async (i: number, mas: Fila, ruta = 'cambiar') => {
    const { id, version } = (await clases())[i];
    const cuerpo = { version, cambios: { id_tutor: s.tutorBeto }, ...mas };
    return s.e.llamar('post', `agenda/cursos/sesiones/${id}/${ruta}`, cuerpo, coord());
  };
  beforeEach(async () => {
    await s.e.sql(`UPDATE servicios_educativos.clase_curso SET estado = 'Cancelada'`);
    curso = await s.curso();
  });

  it.each([
    ['ESTA', ['ana', 'beto', 'ana', 'ana', 'ana']],
    ['SIGUIENTES', ['ana', 'beto', 'beto', 'beto', 'beto']],
    ['TODAS', ['beto', 'beto', 'beto', 'beto', 'beto']],
  ])('%s', async (alcance, esperado) => {
    const { status } = await pasar(1, { alcance });
    expect(status).toBeLessThan(300);
    expect(await tutores()).toEqual(esperado);
    expect([await s.tipos(s.ana), await s.tipos(s.beto)]).toEqual([['CLASE_QUITADA'], ['CLASE_ASIGNADA']]);
  });

  it('una sola clase abre su ficha; las ya dadas no cambian ni se avisan', async () => {
    await pasar(1, { alcance: 'ESTA' });
    const [, { id }] = await clases();
    expect((await avisos(s.beto))[0]).toMatchObject({
      ...{ titulo: 'Tienes una clase nueva', enlace: `/tutor/cursos/${id}` },
      texto: expect.stringMatching(/, el 09\/03 a las 08:00\.$/),
    });
    await s.reloj('2027-03-10T08:00:00');
    expect((await pasar(2, { alcance: 'TODAS' })).status).toBeLessThan(300);
    expect(await tutores()).toEqual(['ana', 'beto', 'beto', 'beto', 'beto']);
  });

  it('choque del nuevo: no guarda nada, y se puede saltar', async () => {
    await s.crear({ fecha: '2027-03-16', hora_inicio: '09:00', hora_fin: '10:00', id_tutor: s.tutorBeto });
    const { status, body } = await pasar(1, { alcance: 'TODAS' });
    expect([status, body.error.choques.map(({ fecha }: Fila) => fecha)]).toEqual([409, ['2027-03-16']]);
    expect(await s.tipos(s.beto)).toEqual([]);
    expect((await pasar(1, { alcance: 'TODAS', saltar: ['2027-03-16'] })).status).toBeLessThan(300);
    expect(await tutores()).toEqual(['beto', 'beto', 'ana', 'beto', 'beto']);
  });

  describe('desde la pantalla «Clases», sin pasar por el calendario', () => {
    const administra = () => ({ usuario: s.administracion });
    const editar = (metodo: 'put' | 'patch', id: string, cuerpo: Fila) =>
      s.e.llamar(metodo, `servicios_educativos/clase-curso/${id}`, cuerpo, administra());
    const dos = async () => [await s.tipos(s.ana), await s.tipos(s.beto)];

    it.each(['put', 'patch'] as const)('%s: avisa a los dos una vez, aunque se repita', async (metodo) => {
      const [, { id }] = await clases();
      for (let i = 0; i < 2; i += 1) expect((await editar(metodo, id, { id_tutor: s.tutorBeto })).status).toBe(200);
      expect(await dos()).toEqual([['CLASE_QUITADA'], ['CLASE_ASIGNADA']]);
      expect((await avisos(s.beto))[0]).toMatchObject({
        ...{ titulo: 'Tienes una clase nueva', enlace: `/tutor/cursos/${id}` },
        texto: expect.stringMatching(/, el 09\/03 a las 08:00\.$/),
      });
    });

    it('varias a la vez son un solo aviso por persona', async () => {
      const items = (await clases()).slice(1, 4).map(({ id }) => ({ id_clase_curso: id, id_tutor: s.tutorBeto }));
      const { status } = await s.e.llamar('put', 'servicios_educativos/clase-curso/batch', { items }, administra());
      expect(status).toBe(200);
      expect(await dos()).toEqual([['CLASE_QUITADA'], ['CLASE_ASIGNADA']]);
      expect((await avisos(s.beto))[0].titulo).toBe('Tienes 3 clases nuevas');
    });

    it.each(['update', 'upsert'])('importar (%s) también avisa', async (mode) => {
      const [, { id }] = await clases();
      const items = [{ id_clase_curso: id, id_tutor: s.tutorBeto }];
      const ruta = 'servicios_educativos/clase-curso/batch/process';
      const { status, body } = await s.e.llamar('post', ruta, { mode, items }, administra());
      expect([status, body.error]).toEqual([201, undefined]);
      expect(await dos()).toEqual([['CLASE_QUITADA'], ['CLASE_ASIGNADA']]);
    });

    it('dos personas la pasan a la vez: un aviso para cada tutor', async () => {
      const [, { id }] = await clases();
      const cambio = () => editar('patch', id, { id_tutor: s.tutorBeto });
      for (const { status } of await Promise.all([cambio(), cambio(), cambio()])) expect(status).toBe(200);
      expect(await dos()).toEqual([['CLASE_QUITADA'], ['CLASE_ASIGNADA']]);
    });

    it('otra hora la sabe solo su tutor; lo que no se guarda no avisa, y una cancelada no se pasa', async () => {
      const [, { id }, { id: otra }] = await clases();
      expect((await editar('patch', id, { hora_fin_real: '09:30' })).status).toBe(200);
      await s.crear({ fecha: '2027-03-09', hora_inicio: '09:00', hora_fin: '10:00', id_tutor: s.tutorBeto });
      expect((await editar('patch', id, { id_tutor: s.tutorBeto })).status).toBe(409);
      expect((await editar('patch', otra, { id_tutor: s.tutorBeto, estado: 'Cancelada' })).status).toBe(200);
      // A quien la recibiría no se le dice nada; a quien la tenía, que se canceló.
      expect(await dos()).toEqual([['CLASE_MOVIDA', 'CLASE_CANCELADA'], []]);
    });

    it('cancelarla o pasarla a otra fecha se avisa, y volver a programarla también', async () => {
      const [, { id }] = await clases();
      const poner = async (cuerpo: Fila) => expect((await editar('patch', id, cuerpo)).status).toBe(200);
      const [baja, vuelve] = ['CLASE_CANCELADA', 'CLASE_REPUESTA'];
      for (const estado of ['Cancelada', 'Programada', 'Reprogramada', 'Cancelada', 'Programada'])
        await poner({ estado });
      expect(await dos()).toEqual([[baja, vuelve, baja, vuelve], []]);
      // Vuelve con otro tutor: para ese es nueva, y a quien ya se le dijo que no va, nada más.
      await poner({ estado: 'Cancelada' });
      await poner({ estado: 'Programada', id_tutor: s.tutorBeto });
      expect(await dos()).toEqual([[baja, vuelve, baja, vuelve, baja], ['CLASE_ASIGNADA']]);
    });
  });

  describe('cuando la clase ya empezó', () => {
    const editar = (id: string, cuerpo: Fila = { id_tutor: s.tutorBeto }) =>
      s.e.llamar('patch', `servicios_educativos/clase-curso/${id}`, cuerpo, { usuario: s.administracion });

    it('se avisa a los dos, y al que entra no se le repite que empieza', async () => {
      const [, { id }] = await clases();
      await s.reloj('2027-03-09T08:00:30');
      expect((await editar(id)).status).toBe(200);
      await s.a('2027-03-09T08:01:00');
      await s.a('2027-03-09T08:02:00');
      expect([await s.tipos(s.ana), await s.tipos(s.beto)]).toEqual([['CLASE_QUITADA'], ['CLASE_ASIGNADA']]);
      expect((await avisos(s.beto))[0]).toMatchObject({
        ...{ enlace: `/tutor/cursos/${id}` },
        texto: expect.stringMatching(/, el 09\/03 a las 08:00\. Ya empezó\.$/),
      });
      // A quien coordina sí: para esa persona no hubo otro aviso.
      expect(await s.tipos(s.coordinacion)).toEqual(['CLASE_EMPIEZA']);
    });

    it('si después se corre a más tarde, sí se le dice cuando empieza', async () => {
      const [, { id }] = await clases();
      await s.reloj('2027-03-09T08:00:30');
      await editar(id);
      const mover = { hora_inicio_real: '09:00', hora_fin_real: '11:00', estado: 'Programada' };
      expect((await editar(id, mover)).status).toBe(200);
      await s.a('2027-03-09T09:00:00');
      expect(await s.tipos(s.beto)).toContain('CLASE_EMPIEZA');
    });

    it('recibir otra clase no calla el comienzo de la propia', async () => {
      await s.crear({ fecha: '2027-03-09', hora_inicio: '08:00', hora_fin: '09:00', id_tutor: s.tutorBeto });
      const [, , { id }] = await clases();
      await s.reloj('2027-03-09T08:00:10');
      expect((await editar(id)).status).toBe(200);
      await s.a('2027-03-09T08:01:00');
      expect((await s.tipos(s.beto)).sort()).toEqual(['CLASE_ASIGNADA', 'CLASE_EMPIEZA']);
    });

    it('terminada, ya no se avisa', async () => {
      const [, { id }] = await clases();
      await s.reloj('2027-03-09T10:00:00');
      await editar(id);
      expect([await s.tipos(s.ana), await s.tipos(s.beto)]).toEqual([[], []]);
    });
  });
});
