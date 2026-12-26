import { crearPersona, unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { crearFichaTutor, crearUsuario } from './personas';

jest.setTimeout(180000);

let e: Entorno;
let direccion: number;
let maria: number;
let nunez: number;

beforeAll(async () => {
  e = await crearEntorno('busqueda', { permisosReales: true });
  direccion = await crearUsuario(e, ['DIRECCION']);
  [maria, nunez] = [await crearUsuario(e, ['CAJERO']), await crearUsuario(e, ['CAJERO'])];
  const poner = (id: number, ...datos: string[]) =>
    e.sql('UPDATE persona.persona SET nombres = $2, apellidos = $3, email = $4 WHERE id_persona = $1', [id, ...datos]);
  await poner(maria, 'OFÉLIA José', 'Güemes', 'ofelia.prueba@example.invalid');
  await poner(nunez, 'Íñigo', 'Ñuñez', 'otro.prueba@example.invalid');
  await e.sql(`UPDATE persona.persona_usuario SET nombre_usuario = 'caja.central' WHERE id_persona = $1`, [nunez]);
});
afterAll(() => e?.cerrar());

const buscar = async (ruta: string, search: string) => {
  const { status, body } = await e.llamar('get', `${ruta}search=${encodeURIComponent(search)}`, undefined, {
    usuario: direccion,
  });
  expect(status).toBe(200);
  return body;
};

describe('GET personas/usuario?search=', () => {
  it.each([
    ['ofelia', () => [maria]],
    ['  GUEMES ', () => [maria]],
    ['güemes ofélia', () => [maria]],
    ['nunez', () => [nunez]],
    ['INIGO', () => [nunez]],
    ['CAJA.CENT', () => [nunez]],
    ['prueba@example', () => [maria, nunez]],
    ['ofelia nunez', () => []],
    ['ofe\u0301lia gu\u0308emes', () => [maria]],
    ['o\\felia', () => []],
    ['100%_', () => []],
  ])('«%s» filtra la lista y el conteo', async (texto, esperados) => {
    const { data, total } = await buscar('personas/usuario?', texto);
    const ids = data.map((fila: Fila) => Number(fila.id_persona)).sort((a: number, b: number) => a - b);
    expect([ids, total]).toEqual([esperados(), esperados().length]);
  });

  it('se combina con los demás filtros y con las páginas', async () => {
    const { data, total } = await buscar('personas/usuario?estado_registro=Activo&limit=1&', 'prueba@example');
    expect([data.length, total]).toEqual([1, 2]);
    expect((await buscar('personas/usuario?estado_registro=Inactivo&', 'ofelia')).total).toBe(0);
  });

  it('dos textos a la vez no devuelven la lista entera', async () => {
    for (const ruta of ['personas/usuario?', 'personas/acceso/candidatos?', 'personas/selector?tipo=tutor&']) {
      for (const consulta of ['search=a&search=b', 'search[x]=a']) {
        const { status, body } = await e.llamar('get', `${ruta}${consulta}`, undefined, { usuario: direccion });
        expect([ruta, status, body.error?.field]).toEqual([ruta, 400, 'search']);
      }
    }
  });

  it('no busca en la clave ni la muestra', async () => {
    await e.sql(`UPDATE persona.persona_usuario SET contrasena_hash = 'zzsecretozz' WHERE id_persona = $1`, [maria]);
    expect((await buscar('personas/usuario?', 'zzsecreto')).total).toBe(0);
  });

  it('también en estudiantes, padres y tutores', async () => {
    const id = await crearPersona(e, 'Adrián');
    await crearFichaTutor(e, id);
    const { data } = await buscar('personas/tutor?', 'ADRIAN');
    expect(data.map((fila: Fila) => Number(fila.id_persona))).toEqual([id]);
    for (const ruta of ['personas/estudiante?', 'personas/padre?']) {
      expect((await buscar(ruta, unico('nadie'))).total).toBe(0);
    }
  });
});

it('el selector y los candidatos ignoran tildes y mayúsculas, sin depender del idioma de la base', async () => {
  const id = await crearPersona(e, 'ÁNGELA Peñón');
  await crearFichaTutor(e, id);
  for (const texto of ['angela', 'ÁNGELA', 'ángela pen', 'PEÑON']) {
    const selector = await buscar('personas/selector?tipo=tutor&', texto);
    expect([texto, selector.data.map((f: Fila) => f.nombre)]).toEqual([texto, ['ÁNGELA Peñón Prueba']]);
    const candidatos = await buscar('personas/acceso/candidatos?', texto);
    expect([texto, candidatos.data.map((f: Fila) => Number(f.id_persona)), candidatos.total]).toEqual([texto, [id], 1]);
  }
});
