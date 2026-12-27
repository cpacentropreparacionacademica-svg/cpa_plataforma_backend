import type { Fila } from '../etapa1/entorno';
import { clave, crearEscenario, Escenario } from './agenda';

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
    expect(await generales()).toEqual(['Ondas']);
    expect((await editar(id, { tema: 'Sonido', estado_registro: false })).status).toBe(200);
    expect(await generales()).toEqual(['Ondas']);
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

  it('reactivar un solo subtema no reactiva la fila general que se dio de baja', async () => {
    const { body } = await alta('Óptica', 'Lentes');
    for (const { id } of await filas()) await editar(id, { estado_registro: false });
    expect((await editar(body.data.id_tree, { estado_registro: true })).status).toBe(200);
    expect((await filas()).map(({ subtema, activa }) => [subtema, activa])).toEqual([
      ['Lentes', true],
      ['General', false],
    ]);
  });

  describe('al cambiar el nombre', () => {
    /** `[materia, tema, subtema, activa]` de las materias de esta prueba. */
    const arbol = async (): Promise<Fila[]> =>
      (
        await s.e.sql(
          `SELECT nombre, tema, subtema, estado_registro AS activa, id_tree::text AS id
             FROM servicios_educativos.materia_tree WHERE starts_with(nombre, $1) ORDER BY nombre, tema, subtema`,
          [materia],
        )
      ).map((fila) => ({ ...fila, nombre: fila.nombre.slice(materia.length) }));
    const forma = async () =>
      (await arbol()).map(({ nombre, tema, subtema, activa }) => [nombre, tema, subtema, activa].join('/'));
    const idDe = async (tema: string, subtema = 'General', nombre = '') =>
      (await arbol()).find((f) => f.tema === tema && f.subtema === subtema && f.nombre === nombre)?.id;
    const bien = async (id: unknown, cuerpo: Fila) => {
      const { status, body } = await editar(id, cuerpo);
      expect([status, body.error]).toEqual([200, undefined]);
      return body.data;
    };
    let hora = 7;
    const agendar = (id: unknown) => {
      const en = String((hora += 1)).padStart(2, '0');
      return s.crear({ id_materia: id, hora_inicio: `${en}:00`, hora_fin: `${en}:45` });
    };
    beforeEach(async () => {
      hora = 7;
      await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion CASCADE`);
      for (const subtema of ['Uso', 'Orden']) expect((await alta('Tcla', subtema)).status).toBe(201);
    });

    it('un tema, de a una fila: no queda el nombre viejo y la general es la misma', async () => {
      const general = await idDe('Tcla');
      const cita = await agendar(general);
      await bien(await idDe('Tcla', 'Uso'), { tema: 'Tecla' });
      // A medias conviven los dos.
      expect(await forma()).toEqual([
        ...['/Tcla/General/true', '/Tcla/Orden/true'],
        ...['/Tecla/General/true', '/Tecla/Uso/true'],
      ]);
      await bien(await idDe('Tcla', 'Orden'), { tema: 'Tecla' });
      expect(await forma()).toEqual(['/Tecla/General/true', '/Tecla/Orden/true', '/Tecla/Uso/true']);
      expect(await idDe('Tecla')).toBe(general);
      const vista = await s.e.ok('get', `agenda/citas/${cita.id_cita}`, undefined, { usuario: s.coordinacion });
      expect(vista.materia).toMatchObject({ id: general, tema: 'Tecla' });
    });

    it.each([
      ['Uso', 'Orden', 'General'],
      ['General', 'Uso', 'Orden'],
      ['Uso', 'General', 'Orden'],
    ])('una materia, fila por fila (%s, %s, %s): ninguna falla y conserva todo', async (...orden) => {
      const ids = await Promise.all(orden.map((subtema) => idDe('Tcla', subtema)));
      const general = await idDe('Tcla');
      await s.e.sql(
        `INSERT INTO servicios_educativos.tarifa_clase (id_materia_tree, precio_hora, vigente_desde)
         VALUES ($1, 77, '2026-01-01')`,
        [general],
      );
      for (const id of ids) await bien(id, { nombre: `${materia} bis` });
      expect(await forma()).toEqual([' bis/Tcla/General/true', ' bis/Tcla/Orden/true', ' bis/Tcla/Uso/true']);
      expect(await idDe('Tcla', 'General', ' bis')).toBe(general);
      expect((await agendar(general)).precio_alumno).toBe('57.75');
    });

    it('si el nuevo ya tiene la suya en uso, la anterior queda de baja con sus clases, que se siguen editando', async () => {
      await alta('Tecla', 'Marcas');
      const [vieja, nueva] = [await idDe('Tcla'), await idDe('Tecla')];
      const cita = await agendar(vieja);
      await agendar(nueva);
      await s.e.sql(
        `INSERT INTO servicios_educativos.tarifa_clase (id_materia_tree, precio_hora, vigente_desde)
         VALUES ($1, 60, '2026-01-01'), ($1, 70, '2026-06-01'), ($2, 65, '2026-06-01')`,
        [vieja, nueva],
      );
      for (const subtema of ['Uso', 'Orden']) await bien(await idDe('Tcla', subtema), { tema: 'Tecla' });
      const queda = [
        ...['/Tcla/General/false', '/Tecla/General/true'],
        ...['/Tecla/Marcas/true', '/Tecla/Orden/true', '/Tecla/Uso/true'],
      ];
      expect(await forma()).toEqual(queda);
      expect([await idDe('Tcla'), await idDe('Tecla')]).toEqual([vieja, nueva]);
      // Las dos materias son la misma: ninguna tarifa se queda en la fila de baja ni pierde su fecha.
      const tarifas = await s.e.sql(
        `SELECT t.precio_hora::int AS precio, m.estado_registro AS activa FROM servicios_educativos.tarifa_clase t
           JOIN servicios_educativos.materia_tree m ON m.id_tree = t.id_materia_tree WHERE m.nombre = $1 ORDER BY 1`,
        [materia],
      );
      expect(tarifas).toEqual([60, 65, 70].map((precio) => ({ precio, activa: true })));
      // Renombrarla a mano hacia una en uso, o de baja, avisa que ya existe y no cambia nada.
      const rechazo = async (id: unknown) => {
        const antes = await arbol();
        const { status, body } = await editar(id, { tema: 'Tecla' });
        expect([status, body.error.code]).toEqual([409, 'DUPLICADO']);
        expect(await arbol()).toEqual(antes);
      };
      await rechazo(vieja);
      await alta('Techo', 'Uno');
      await rechazo(await idDe('Techo'));
      await bien(nueva, { estado_registro: false });
      await rechazo(await idDe('Techo'));
      await bien(nueva, { estado_registro: true });
      await bien(await idDe('Techo'), { estado_registro: false });
      // Repetir un cambio que ya está hecho no falla.
      for (let i = 0; i < 2; i += 1) await bien(nueva, { tema: 'Tecla' });
      // La clase conserva su materia aunque la pantalla la mande de nuevo; ponerla en otra clase, no.
      const cambio = (id: string, cambios: Fila, version = 1) =>
        s.e.llamar('patch', `agenda/citas/${id}`, { version, cambios }, { usuario: s.coordinacion });
      expect((await cambio(cita.id_cita, { id_materia: vieja, nota: 'Trae calculadora' })).status).toBe(200);
      const otra = await agendar(nueva);
      expect((await cambio(otra.id_cita, { id_materia: vieja })).body.error.code).toBe('REFERENCIA_INEXISTENTE');
    });

    it('si la general estaba de baja, sigue de baja con el nombre nuevo', async () => {
      const general = await idDe('Tcla');
      await bien(general, { estado_registro: false });
      await bien(await idDe('Tcla', 'Orden'), { estado_registro: false });
      await bien(await idDe('Tcla', 'Uso'), { tema: 'Tecla' });
      expect(await forma()).toEqual(['/Tcla/Orden/false', '/Tecla/General/false', '/Tecla/Uso/true']);
      expect(await idDe('Tecla')).toBe(general);
    });

    it('ir y volver deja todo como estaba', async () => {
      const antes = await arbol();
      for (const tema of ['Tecla', 'Tcla'])
        for (const { id } of antes.filter(({ subtema }) => subtema !== 'General')) await bien(id, { tema });
      expect(await arbol()).toEqual(antes);
    });

    it('en lote, y con SQL en una sola orden', async () => {
      const antes = await arbol();
      const items = antes.map(({ id }) => ({ id_tree: id, tema: 'Tecla' }));
      expect((await s.e.llamar('put', `${ruta}/batch`, { items }, como())).status).toBe(200);
      const iguales = (tema: string, nombre = '') => antes.map((fila) => ({ ...fila, tema, nombre }));
      expect(await arbol()).toEqual(iguales('Tecla'));
      await s.e.sql(`UPDATE servicios_educativos.materia_tree SET nombre = nombre || ' bis' WHERE nombre = $1`, [
        materia,
      ]);
      expect(await arbol()).toEqual(iguales('Tecla', ' bis'));
    });

    it('un subtema repetido o la materia misma siguen avisando que ya existen', async () => {
      await alta('Tecla', 'Uso');
      expect((await editar(await idDe('Tcla', 'Uso'), { tema: 'Tecla' })).body.error.code).toBe('DUPLICADO');
      await alta('General', 'General');
      const { body } = await s.e.llamar(
        'post',
        ruta,
        { nombre: `${materia} x`, tema: 'General', subtema: 'General' },
        como(),
      );
      expect((await editar(body.data.id_tree, { nombre: materia })).body.error.code).toBe('DUPLICADO');
    });

    it('a la vez, con clases que se agendan en medio: nadie falla y queda una sola general', async () => {
      for (let i = 0; i < 20; i += 1) {
        const [de, a] = i % 2 ? ['Tecla', 'Tcla'] : ['Tcla', 'Tecla'];
        const general = await idDe(de);
        const ids = await Promise.all(['Uso', 'Orden', 'General'].map((subtema) => idDe(de, subtema)));
        const [clase, ...cambios] = await Promise.all([
          s.e.llamar(
            'post',
            'agenda/citas',
            s.cita({ id_materia: general, fecha: `2027-04-${String(i + 1).padStart(2, '0')}` }),
            { usuario: s.coordinacion, clave: clave() },
          ),
          ...ids.map((id) => editar(id, { tema: a })),
          editar(ids[i % 3], { tema: a }),
        ]);
        expect([clase.status, ...cambios.map(({ status }) => status)]).toEqual([201, 200, 200, 200, 200]);
        expect(await forma()).toEqual([`/${a}/General/true`, `/${a}/Orden/true`, `/${a}/Uso/true`]);
        expect(await idDe(a)).toBe(general);
      }
    });
  });
});
