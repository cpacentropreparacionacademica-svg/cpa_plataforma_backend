import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { navegador } from './equipos';
import { Avisos, crearAvisos } from './escenario';

jest.setTimeout(300000);

let s: Avisos;
beforeAll(async () => {
  s = await crearAvisos('cancelaciones');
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
const materia = async () =>
  (await s.e.sql(`SELECT nombre FROM servicios_educativos.materia_tree WHERE id_tree = $1`, [s.materia]))[0].nombre;
const cancelar = ({ id_cita, version }: Fila, mas: Fila = {}) =>
  s.e.ok('post', `agenda/citas/${id_cita}/cancelar`, { version, motivo: 'AVISO_ALUMNO', ...mas }, coord());
const deshacer = ({ operacion }: Fila) => s.e.ok('post', `agenda/operaciones/${operacion.id}/deshacer`, {}, coord());
const serie = async () => {
  const pedido = s.cita({ repeticion: { dias: [1], termina: { tras: 3 } } });
  const { citas } = await s.e.ok('post', 'agenda/citas', pedido, coord());
  await s.limpiar();
  return citas;
};
const clases = (curso: string) =>
  s.e.sql(
    `SELECT id_clase_curso::text AS id, fecha::text, version_registro AS version
       FROM servicios_educativos.clase_curso WHERE id_curso_version = $1 ORDER BY fecha`,
    [curso],
  );
const suspender = async (dia: string) => {
  const rango = { desde: dia, hasta: dia };
  const { revision } = await s.e.ok('post', 'agenda/suspensiones/revisar', rango, coord());
  return s.e.ok('post', 'agenda/suspensiones', { ...rango, detalle: 'Paro cívico', revision }, coord());
};

it('una clase cancelada: se entera su tutor, llega a su teléfono, y si se deshace también', async () => {
  const [cita] = await serie();
  await s.sesion(s.ana, 'equipo-ana');
  await s.registrar(s.ana, navegador().alta);
  const hecha = await cancelar(cita, { detalle: 'Lo pidió su mamá' });
  const enlace = '/calendario?fecha=2027-03-01';
  const texto = `${await materia()}, el 01/03 a las 15:00.`;
  expect(await avisos(s.ana)).toEqual([
    { tipo: 'CLASE_CANCELADA', titulo: 'Se canceló una clase tuya', texto, enlace },
  ]);
  expect(await avisos(s.beto)).toEqual([]);
  await s.a('2027-03-01T08:01:00');
  expect(s.salidas).toHaveLength(1);
  await deshacer(hecha);
  expect((await avisos(s.ana))[1]).toEqual({
    ...{ tipo: 'CLASE_REPUESTA', titulo: 'Tu clase cancelada sí se dará', texto, enlace },
  });
});

it('toda la serie es un solo aviso, y cancelar dos veces con el mismo envío no lo repite', async () => {
  const [cita] = await serie();
  const opciones = coord();
  const cuerpo = { version: cita.version, motivo: 'AVISO_ALUMNO', alcance: 'TODAS' };
  for (let i = 0; i < 2; i += 1) await s.e.ok('post', `agenda/citas/${cita.id_cita}/cancelar`, cuerpo, opciones);
  expect(await avisos(s.ana)).toMatchObject([
    { titulo: 'Se cancelaron 3 clases tuyas', texto: `${await materia()}, del 01/03 al 15/03.` },
  ]);
});

it('la que ya terminó no se avisa, ni a quien la cancela', async () => {
  const [cita] = await serie();
  await s.reloj('2027-03-02T08:00:00');
  await cancelar(cita);
  expect(await s.tipos(s.ana)).toEqual([]);
  expect(await s.tipos(s.coordinacion)).toEqual([]);
});

it('una clase de curso, y el curso que termina antes', async () => {
  const curso = await s.curso();
  const [, segunda] = await clases(curso);
  const quitar = (id: string, version: number, alcance: string) =>
    s.e.ok('post', `agenda/cursos/sesiones/${id}/cancelar`, { version, motivo: 'Viaje', alcance }, coord());
  await quitar(segunda.id, segunda.version, 'ESTA');
  const [, , tercera] = await clases(curso);
  await quitar(tercera.id, tercera.version, 'SIGUIENTES');
  expect((await avisos(s.ana)).map(({ titulo }) => titulo)).toEqual([
    'Se canceló una clase tuya',
    expect.stringMatching(/^Se cancelaron \d clases tuyas$/),
  ]);
});

it('al cambiar los días de un curso se dice lo que ya no va, y a quien lo pierde, que se canceló', async () => {
  const repetir = async (id: string, dia: string, hasta: string) => {
    const [{ version }] = await s.e.sql(
      `SELECT version_registro AS version FROM servicios_educativos.curso_version WHERE id_curso_version = $1`,
      [id],
    );
    const cuerpo = { version, horario: [{ dia, desde: '08:00', hasta: '10:00' }] };
    const repeticion = { cada_semanas: 1, termina: { fecha: hasta } };
    return s.e.ok('post', `agenda/cursos/${id}/repeticion`, { ...cuerpo, repeticion }, coord());
  };
  const curso = await s.curso();
  const nombre = async (id: string) =>
    (
      await s.e.sql(`SELECT nombre_version AS n FROM servicios_educativos.curso_version WHERE id_curso_version = $1`, [
        id,
      ])
    )[0].n;
  await repetir(curso, 'jueves', '2027-03-31');
  // Dice todas las que ya no van, desde la más próxima.
  expect(await avisos(s.ana)).toEqual([
    {
      ...{ tipo: 'CLASE_CANCELADA', titulo: 'Cambiaron los días de tu curso', enlace: '/calendario?fecha=2027-03-02' },
      texto: `${await nombre(curso)}: ya no van las 5 clases del 02/03 al 30/03. Mira los días nuevos en el calendario.`,
    },
  ]);
  await s.limpiar();
  // Solo acortarlo sí es cancelar.
  await repetir(curso, 'jueves', '2027-03-12');
  expect((await avisos(s.ana)).map(({ titulo }) => titulo)).toEqual(['Se cancelaron 2 clases tuyas']);
  await s.limpiar();
  // Beto cubría una: al cambiar los días todas quedan para Ana.
  const otro = await s.curso({ horario: [{ dia: 'miercoles', desde: '08:00', hasta: '10:00' }] });
  const [, suya] = await clases(otro);
  const cambio = { version: suya.version, cambios: { id_tutor: s.tutorBeto }, alcance: 'ESTA' };
  await s.e.ok('post', `agenda/cursos/sesiones/${suya.id}/cambiar`, cambio, coord());
  await s.limpiar();
  await repetir(otro, 'viernes', '2027-03-31');
  const titulos = async (usuario: number) => (await avisos(usuario)).map(({ titulo }) => titulo);
  expect(await titulos(s.beto)).toEqual(['Se canceló una clase tuya']);
  expect(await titulos(s.ana)).toEqual(['Cambiaron los días de tu curso']);
});

it('a quien ya no es tutor no se le avisa', async () => {
  const [cita] = await serie();
  const baja = (activa: boolean) =>
    s.e.sql(`UPDATE persona.persona_tutor SET estado_registro = $2 WHERE id_tutor = $1`, [s.tutorAna, activa]);
  await baja(false);
  try {
    await cancelar(cita);
  } finally {
    await baja(true);
  }
  expect(await avisos(s.ana)).toEqual([]);
});

it('un paro cancela particulares y de curso: un aviso por tutor, y otro al deshacerlo', async () => {
  const curso = await s.curso();
  const [{ fecha }] = await clases(curso);
  await s.crear({ fecha });
  await s.crear({ fecha, id_tutor: s.tutorBeto, id_aula: s.aula2, alumnos: [s.alumnos[1]] });
  await s.limpiar();
  const hecho = await suspender(fecha);
  const dia = `${fecha.slice(8, 10)}/${fecha.slice(5, 7)}`;
  const [suyo] = await avisos(s.ana);
  expect(suyo.titulo).toBe('Se cancelaron 2 clases tuyas');
  expect(suyo.texto).toMatch(new RegExp(` y .*, el ${dia}\\.$`));
  expect(await s.tipos(s.beto)).toEqual(['CLASE_CANCELADA']);
  await deshacer(hecho);
  expect((await avisos(s.ana)).map(({ titulo }) => titulo)[1]).toBe('2 clases canceladas sí se darán');
  expect(await s.tipos(s.beto)).toEqual(['CLASE_CANCELADA', 'CLASE_REPUESTA']);
});

describe('«Probar» dice la próxima clase de verdad', () => {
  const probar = async (usuario: number) => {
    await s.e.ok('post', 'avisos/prueba', undefined, { usuario });
    return (await avisos(usuario))[0];
  };

  it('al tutor la suya, y a coordinación la del centro', async () => {
    await s.crear({ fecha: '2027-03-01', hora_inicio: '10:00', hora_fin: '11:00', id_tutor: s.tutorBeto });
    const mia = await s.crear({ fecha: '2027-03-02' });
    expect(await probar(s.ana)).toEqual({
      ...{ tipo: 'PRUEBA', titulo: 'Tu próxima clase', enlace: `/calendario?cita=${mia.id_cita}` },
      texto: expect.stringMatching(/ en .*, el 02\/03 a las 15:00\.$/),
    });
    expect(await probar(s.coordinacion)).toMatchObject({
      titulo: 'La próxima clase del centro',
      texto: expect.stringMatching(/, el 01\/03 a las 10:00\.$/),
    });
  });

  it('sin ninguna, lo dice', async () => {
    expect(await probar(s.ana)).toMatchObject({ titulo: 'Los avisos funcionan', enlace: '/calendario' });
  });

  it('con una clase de curso abre esa clase', async () => {
    const [primera] = await clases(await s.curso());
    expect(await probar(s.ana)).toMatchObject({ enlace: `/tutor/cursos/${primera.id}` });
    expect(await probar(s.coordinacion)).toMatchObject({ enlace: `/calendario?curso=${primera.id}` });
  });
});
