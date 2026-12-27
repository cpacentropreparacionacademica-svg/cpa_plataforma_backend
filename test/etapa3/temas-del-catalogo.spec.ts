import type { Fila } from '../etapa1/entorno';
import { crearEscenario, Escenario } from './agenda';

jest.setTimeout(120000);

describe('Cada tema del catálogo se puede elegir solo', () => {
  let s: Escenario;
  let numero = 0;
  let materia: string;
  beforeAll(async () => {
    s = await crearEscenario('temas_catalogo');
  });
  afterAll(() => s?.e.cerrar());
  beforeEach(() => {
    materia = `Materia ${(numero += 1)}`;
  });

  const ruta = 'servicios_educativos/materia-tree';
  const como = () => ({ usuario: s.administracion });
  const alta = (tema: string, subtema: string, mas: Fila = {}) =>
    s.e.llamar('post', ruta, { nombre: materia, tema, subtema, ...mas }, como());
  const editar = (id: unknown, cuerpo: Fila) => s.e.llamar('patch', `${ruta}/${String(id)}`, cuerpo, como());
  const filas = () =>
    s.e.sql(
      `SELECT id_tree::text AS id, tema, subtema, estado_registro AS activa, id_usuario::text AS autor
         FROM servicios_educativos.materia_tree WHERE nombre = $1 ORDER BY id_tree`,
      [materia],
    );
  const generales = async () => (await filas()).filter(({ subtema }) => subtema === 'General').map(({ tema }) => tema);

  it('al agregar un tema aparece su fila, con el mismo autor, y se agenda con ella', async () => {
    expect((await alta('Óptica', 'Lentes')).status).toBe(201);
    expect((await alta('Óptica', 'Espejos')).status).toBe(201);
    const [, general] = await filas();
    expect(await generales()).toEqual(['Óptica']);
    expect(general).toMatchObject({ subtema: 'General', activa: true, autor: String(s.administracion) });
    const { temas } = await s.e.ok('get', 'agenda/configuracion', undefined, { usuario: s.coordinacion });
    expect(temas).toContainEqual({ id: general.id, materia, tema: 'Óptica', subtema: null });
    expect((await s.crear({ id_materia: general.id })).materia).toMatchObject({ tema: 'Óptica', subtema: null });
  });

  it('cambiar de tema o reactivar también la agrega; dar de baja, no', async () => {
    const [{ id }] = await s.e.sql(
      `INSERT INTO servicios_educativos.materia_tree (nombre, tema, subtema, estado_registro)
       VALUES ($1, 'Calor', 'Gases', false) RETURNING id_tree AS id`,
      [materia],
    );
    expect(await generales()).toEqual([]);
    expect((await editar(id, { estado_registro: true })).status).toBe(200);
    expect(await generales()).toEqual(['Calor']);
    expect((await editar(id, { tema: 'Ondas' })).status).toBe(200);
    expect(await generales()).toEqual(['Calor', 'Ondas']);
    expect((await editar(id, { tema: 'Sonido', estado_registro: false })).status).toBe(200);
    expect(await generales()).toEqual(['Calor', 'Ondas']);
  });

  it('la materia sola no gana nada, y una fila dada de baja a propósito se queda así', async () => {
    expect((await alta('General', 'General')).status).toBe(201);
    expect((await alta('Fuerzas', 'General', { estado_registro: false })).status).toBe(201);
    expect((await alta('Fuerzas', 'Roce')).status).toBe(201);
    expect((await filas()).map(({ tema, subtema, activa }) => [tema, subtema, activa])).toEqual([
      ['General', 'General', true],
      ['Fuerzas', 'General', false],
      ['Fuerzas', 'Roce', true],
    ]);
  });

  it('una carga que trae la fila general después de sus subtemas entra completa', async () => {
    const items = [
      { nombre: materia, tema: 'Álgebra', subtema: 'Límites' },
      { nombre: materia, tema: 'Álgebra', subtema: 'General' },
    ];
    expect((await s.e.llamar('post', `${ruta}/batch`, { items }, como())).status).toBe(201);
    expect(await filas()).toHaveLength(2);
  });

  it('altas a la vez, también en órdenes opuestos: una sola fila por tema y ningún error', async () => {
    for (let i = 0; i < 15; i += 1) {
      const nombre = `${materia} ${i}`;
      const lote = (temas: string[], subtema: string) =>
        s.e.llamar('post', `${ruta}/batch`, { items: temas.map((tema) => ({ nombre, tema, subtema })) }, como());
      const respuestas = await Promise.all([
        lote(['A', 'B', 'C'], 'uno'),
        lote(['C', 'B', 'A'], 'dos'),
        lote(['B', 'A', 'C'], 'tres'),
        s.e.llamar('post', ruta, { nombre, tema: 'A', subtema: 'cuatro' }, como()),
      ]);
      expect(respuestas.map(({ status }) => status)).toEqual([201, 201, 201, 201]);
      const [cuenta] = await s.e.sql(
        `SELECT count(*)::int AS todas, count(*) FILTER (WHERE subtema = 'General')::int AS generales
           FROM servicios_educativos.materia_tree WHERE nombre = $1`,
        [nombre],
      );
      expect(cuenta).toEqual({ todas: 13, generales: 3 });
    }
  });
});
