import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { navegador } from './equipos';
import { Avisos, crearAvisos } from './escenario';

jest.setTimeout(300000);

let s: Avisos;
beforeAll(async () => {
  s = await crearAvisos('movidas_y_nuevas');
});
afterAll(() => s?.e.cerrar());
beforeEach(async () => {
  await s.limpiar();
  await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion CASCADE`);
  await s.e.sql(`DELETE FROM servicios_educativos.clase_por_hora`);
  await s.e.sql(`UPDATE servicios_educativos.clase_curso SET estado = 'Cancelada'`);
  await s.reloj('2027-03-01T08:00:00');
});

const coord = () => ({ usuario: s.coordinacion, clave: clave() });
const avisos = async (usuario: number) =>
  (await s.bandeja(usuario)).data.map(({ tipo, titulo, texto, enlace }) => ({ tipo, titulo, texto, enlace })).reverse();
const titulos = async (usuario = s.ana) => (await avisos(usuario)).map(({ titulo }) => titulo);
const materia = async () =>
  (await s.e.sql(`SELECT nombre FROM servicios_educativos.materia_tree WHERE id_tree = $1`, [s.materia]))[0].nombre;
const pedir = (datos: Fila = {}, quien = coord()) => s.e.ok('post', 'agenda/citas', s.cita(datos), quien);
const tresLunes = { repeticion: { dias: [1], termina: { tras: 3 } } };
const mover = ({ id_cita, version }: Fila, cambios: Fila, mas: Fila = {}) =>
  s.e.ok('patch', `agenda/citas/${id_cita}`, { version, cambios, ...mas }, coord());
const deshacer = ({ operacion }: Fila) => s.e.ok('post', `agenda/operaciones/${operacion.id}/deshacer`, {}, coord());
const clases = (curso: string) =>
  s.e.sql(
    `SELECT id_clase_curso::text AS id, fecha::text, version_registro AS version FROM servicios_educativos.clase_curso
      WHERE id_curso_version = $1 AND estado = 'Programada' ORDER BY fecha`,
    [curso],
  );

describe('clase particular', () => {
  it('nueva: se entera su tutor, una vez aunque el envío se repita, y llega a su teléfono', async () => {
    await s.sesion(s.ana, 'equipo-ana');
    await s.registrar(s.ana, navegador().alta);
    const quien = coord();
    const pedido = s.cita({ fecha: '2027-03-02' });
    const { citas } = await s.e.ok('post', 'agenda/citas', pedido, quien);
    await s.e.ok('post', 'agenda/citas', pedido, quien);
    expect(await avisos(s.ana)).toEqual([
      {
        ...{ tipo: 'CLASE_ASIGNADA', titulo: 'Tienes una clase nueva' },
        texto: expect.stringMatching(/ en .*, el 02\/03 a las 15:00\.$/),
        enlace: `/calendario?cita=${citas[0].id_cita}`,
      },
    ]);
    expect([await avisos(s.beto), await avisos(s.coordinacion)]).toEqual([[], []]);
    await s.a('2027-03-01T08:01:00');
    expect(s.salidas).toHaveLength(1);
  });

  it('varias juntas son un aviso; si se deshace, se dice que no van', async () => {
    const hecho = await pedir(tresLunes);
    expect(await titulos()).toEqual(['Tienes 3 clases nuevas']);
    await deshacer(hecho);
    expect(await titulos()).toEqual(['Tienes 3 clases nuevas', 'Se cancelaron 3 clases tuyas']);
  });

  it('la que se registra cuando ya pasó no se avisa', async () => {
    await s.reloj('2027-03-01T20:00:00');
    await pedir({ motivo_atraso: 'Se olvidó anotar' });
    expect(await titulos()).toEqual([]);
  });

  it('a otra hora: dice la de ahora y la de antes; al deshacer, al revés', async () => {
    const cita = await s.crear({ fecha: '2027-03-02' });
    const hecho = await mover(cita, { hora_inicio: '16:00', hora_fin: '17:30' });
    const esperado = (ahora: string, antes: string) => ({
      ...{ tipo: 'CLASE_MOVIDA', titulo: 'Tu clase cambió de hora', enlace: `/calendario?cita=${cita.id_cita}` },
      texto: expect.stringMatching(new RegExp(`: ahora es el 02/03, de ${ahora}\\. Antes era de ${antes}\\.$`)),
    });
    expect(await avisos(s.ana)).toEqual([esperado('16:00 a 17:30', '15:00 a \\d\\d:\\d\\d')]);
    await deshacer(hecho);
    expect((await avisos(s.ana))[1]).toEqual(esperado('15:00 a \\d\\d:\\d\\d', '16:00 a 17:30'));
  });

  it('a otro día, y toda la serie en un solo aviso', async () => {
    const { citas } = await pedir(tresLunes);
    await s.limpiar();
    const { citas: movidas } = await mover(citas[0], { fecha: '2027-03-02' }, { alcance: 'TODAS' });
    expect(movidas).toHaveLength(3);
    expect(await avisos(s.ana)).toEqual([
      {
        ...{ tipo: 'CLASE_MOVIDA', titulo: '3 clases tuyas cambiaron de día', enlace: '/calendario?fecha=2027-03-02' },
        texto: expect.stringMatching(
          new RegExp(`^${await materia()}: la primera ahora es el 02/03, de 15:00 .* calendario\\.$`),
        ),
      },
    ]);
  });

  it('reprogramada: un solo aviso, que abre la nueva; al deshacerla, otro', async () => {
    const { id_cita, version } = await s.crear({ fecha: '2027-03-02' });
    const cuerpo = { version, motivo: 'Viaje', fecha: '2027-03-09', hora_inicio: '10:00', hora_fin: '11:30' };
    const hecho = await s.e.ok('post', `agenda/citas/${id_cita}/reprogramar`, cuerpo, coord());
    const [aviso, ...otros] = await avisos(s.ana);
    expect(otros).toEqual([]);
    expect(aviso.titulo).toBe('Tu clase cambió de día');
    expect(aviso.enlace).not.toBe(`/calendario?cita=${id_cita}`);
    await deshacer(hecho);
    expect(await titulos()).toEqual(['Tu clase cambió de día', 'Tu clase cambió de día']);
    expect((await avisos(s.ana))[1].enlace).toBe(`/calendario?cita=${id_cita}`);
  });

  it('cambiar la nota no avisa, y con otro tutor cada uno lee lo suyo', async () => {
    const cita = await s.crear({ fecha: '2027-03-02' });
    const { citas } = await mover(cita, { nota: 'Traer el libro' });
    expect(await titulos()).toEqual([]);
    await mover(citas[0], { hora_inicio: '16:00', hora_fin: '17:30', id_tutor: s.tutorBeto });
    expect([await titulos(), await titulos(s.beto)]).toEqual([['Una clase ya no es tuya'], ['Tienes una clase nueva']]);
  });

  it('una suelta que pasa a repetirse: las que se suman son nuevas', async () => {
    const cita = await s.crear();
    await mover(cita, tresLunes);
    expect(await titulos()).toEqual(['Tienes 2 clases nuevas']);
  });

  it('en un solo cambio, un solo aviso: a otra hora y repetida, o además con otro tutor', async () => {
    const [una, otra] = [await s.crear(), await s.crear({ fecha: '2027-03-02' })];
    await mover(una, { ...tresLunes, hora_inicio: '16:00', hora_fin: '17:30' });
    expect(await avisos(s.ana)).toMatchObject([
      { titulo: 'Tu clase cambió de hora', texto: expect.stringMatching(/ Además, tienes 2 clases nuevas\.$/) },
    ]);
    await mover(otra, { repeticion: { dias: [2], termina: { tras: 3 } }, id_tutor: s.tutorBeto });
    expect(await titulos(s.beto)).toEqual(['Tienes 3 clases nuevas']);
  });

  it('movida a una hora que ya empezó: se dice ahí y no se repite; de una que terminó, nada', async () => {
    const [una, otra] = [await s.crear(), await s.crear({ hora_inicio: '18:00', hora_fin: '19:00' })];
    await s.reloj('2027-03-01T12:00:30');
    const atraso = { motivo_atraso: 'Empezó antes' };
    await mover(una, { hora_inicio: '12:00', hora_fin: '13:00', ...atraso });
    await s.a('2027-03-01T12:01:00');
    expect(await avisos(s.ana)).toMatchObject([{ texto: expect.stringMatching(/ Ya empezó\.$/) }]);
    await mover(otra, { hora_inicio: '09:00', hora_fin: '10:00', ...atraso });
    // La esperaba a las 18:00: se le dice que ya no, sin decir que empezó.
    const [, { texto }] = await avisos(s.ana);
    expect(texto).toMatch(/ de 09:00 a 10:00\. Antes era de 18:00 a 19:00\.$/);
    // Corregir la que ya pasó no le cambia nada.
    const { version } = await s.e.ok('get', `agenda/citas/${otra.id_cita}`, undefined, coord());
    await mover({ ...otra, version }, { hora_inicio: '08:30', hora_fin: '09:30', ...atraso });
    expect(await s.tipos(s.ana)).toEqual(['CLASE_MOVIDA', 'CLASE_MOVIDA']);
  });
});

describe('curso', () => {
  const repetir = async (id: string, horario: Fila | Fila[], hasta: string) => {
    const [{ version }] = await s.e.sql(
      `SELECT version_registro AS version FROM servicios_educativos.curso_version WHERE id_curso_version = $1`,
      [id],
    );
    const repeticion = { cada_semanas: 1, termina: { fecha: hasta } };
    return s.e.ok(
      'post',
      `agenda/cursos/${id}/repeticion`,
      { version, horario: [horario].flat(), repeticion },
      coord(),
    );
  };
  const martes = { dia: 'martes', desde: '08:00', hasta: '10:00' };

  it('nuevo: un aviso por todas sus clases', async () => {
    const { status } = await s.reg(
      'curso',
      {
        ...{ curso: { nombre: 'Curso que se avisa', cupo: 5 }, precio: '400', id_tutor: s.tutorAna },
        ...{ fecha_inicio: '2027-03-01', fecha_fin: '2027-03-31', horario: [martes] },
      },
      s.administracion,
    );
    expect(status).toBe(201);
    expect(await avisos(s.ana)).toMatchObject([
      {
        titulo: 'Tienes 5 clases nuevas',
        texto: expect.stringMatching(/, del 02\/03 al 30\/03\. La primera, a las 08:00\.$/),
      },
    ]);
  });

  it('una clase a otra hora abre esa clase', async () => {
    const [, { id, version }] = await clases(await s.curso());
    const cuerpo = { version, cambios: { hora_inicio: '09:00', hora_fin: '11:00' }, alcance: 'ESTA' };
    await s.e.ok('post', `agenda/cursos/sesiones/${id}/cambiar`, cuerpo, coord());
    expect(await avisos(s.ana)).toEqual([
      {
        ...{ tipo: 'CLASE_MOVIDA', titulo: 'Tu clase cambió de hora', enlace: `/tutor/cursos/${id}` },
        texto: expect.stringMatching(/: ahora es el 09\/03, de 09:00 a 11:00\. Antes era de 08:00 a 10:00\.$/),
      },
    ]);
  });

  it('desde la repetición: otra hora, alargarlo y otros días', async () => {
    const curso = await s.curso();
    await repetir(curso, { ...martes, desde: '09:00', hasta: '11:00' }, '2027-03-31');
    expect(await titulos()).toEqual(['5 clases tuyas cambiaron de hora']);
    await s.limpiar();
    await repetir(curso, { ...martes, desde: '09:00', hasta: '11:00' }, '2027-04-13');
    expect(await titulos()).toEqual(['Tienes 2 clases nuevas']);
    await s.limpiar();
    // Las nuevas no se cuentan aparte: ese aviso ya manda a mirarlas.
    await repetir(curso, { dia: 'jueves', desde: '09:00', hasta: '11:00' }, '2027-04-13');
    expect(await titulos()).toEqual(['Cambiaron los días de tu curso']);
  });

  it('otra hora y un día más, o un día por otro: también un solo aviso', async () => {
    const curso = await s.curso();
    const a = (dia: string, desde: string) => ({ dia, desde, hasta: `${Number(desde.slice(0, 2)) + 2}:00` });
    await repetir(curso, [a('martes', '09:00'), a('jueves', '09:00')], '2027-03-31');
    expect(await avisos(s.ana)).toMatchObject([
      {
        titulo: '5 clases tuyas cambiaron de hora',
        texto: expect.stringMatching(/ Además, tienes 4 clases nuevas\.$/),
      },
    ]);
    await s.limpiar();
    await repetir(curso, [a('martes', '10:00'), a('viernes', '10:00')], '2027-03-31');
    expect(await titulos()).toEqual(['Cambiaron los días de tu curso']);
  });

  it('un día menos y los demás a otra hora: se entera de las dos cosas', async () => {
    const jueves = { ...martes, dia: 'jueves' };
    const curso = await s.curso({ horario: [martes, jueves] });
    await repetir(curso, { ...martes, desde: '09:00', hasta: '11:00' }, '2027-03-31');
    expect(await titulos()).toEqual(['Se cancelaron 4 clases tuyas', '5 clases tuyas cambiaron de hora']);
  });

  it('registrada suelta desde la pantalla «Clases», también', async () => {
    const curso = await s.curso();
    const cuerpo = {
      ...{ id_curso_version: curso, id_tutor: s.tutorBeto, modalidad: 'Online', fecha: '2027-03-04' },
      ...{ hora_inicio_real: '18:00', hora_fin_real: '19:00' },
    };
    const crear = (ruta: string, datos: Fila) =>
      s.e.llamar('post', `servicios_educativos/clase-curso${ruta}`, datos, { usuario: s.administracion });
    const { status, body } = await crear('', cuerpo);
    expect([status, body.error]).toEqual([201, undefined]);
    expect(await titulos(s.beto)).toEqual(['Tienes una clase nueva']);
    await s.limpiar();
    const items = ['2027-03-05', '2027-03-12'].map((fecha) => ({ ...cuerpo, fecha }));
    expect((await crear('/batch', { items })).status).toBe(201);
    expect(await titulos(s.beto)).toEqual(['Tienes 2 clases nuevas']);
  });
});
