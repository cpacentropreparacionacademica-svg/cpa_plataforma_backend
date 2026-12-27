import { readFileSync } from 'fs';
import path from 'path';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';

jest.setTimeout(240000);

let e: Entorno;
const MIGRACION = path.resolve(__dirname, '../../docs/db/migrations/102_codigos_automaticos.sql');
const grupo = async (codigo: string) =>
  Number(
    (await e.sql(`SELECT id_grupo_cuenta AS id FROM contabilidad.grupo_cuenta WHERE codigo = $1`, [codigo]))[0].id,
  );

beforeAll(async () => {
  e = await crearEntorno('codigos');
});
afterAll(() => e?.cerrar());

it.each([
  ['administracion/departamento', { nombre: 'Área nueva' }, /^DEP-\d+$/],
  ['administracion/posicion', { nombre: 'Cargo nuevo' }, /^CAR-\d+$/],
  ['infraestructura/sucursal', { nombre: 'Sucursal nueva' }, /^SUC-\d+$/],
  ['infraestructura/tienda', { nombre: 'Tienda nueva' }, /^TIE-\d+$/],
  ['contabilidad/centro-costo', { nombre: 'Centro nuevo' }, /^CC-\d+$/],
  ['contabilidad/concepto-costo', { nombre: 'Concepto nuevo', tipo_concepto: 'SERVICIO' }, /^CON-\d+$/],
  ['seguridad/rol', { nombre: 'Rol nuevo' }, /^ROL-\d+$/],
])('%s: sin código, o con el código vacío, lo pone el sistema', async (ruta, datos, forma) => {
  const uno = await e.ok('post', ruta, datos);
  const otro = await e.ok('post', ruta, { ...datos, nombre: `${datos.nombre} 2`, codigo: '' });
  expect(uno.codigo).toMatch(forma);
  expect(otro.codigo).toMatch(forma);
  expect(otro.codigo).not.toBe(uno.codigo);
});

it('edificio, producto y lote también', async () => {
  const sucursal = await e.ok('post', 'infraestructura/sucursal', { nombre: 'Con edificio' });
  const edificio = await e.ok('post', 'infraestructura/edificio', {
    nombre: 'Edificio nuevo',
    id_sucursal: Number(sucursal.id_sucursal),
  });
  expect(edificio.codigo).toMatch(/^EDI-\d+$/);
  const bien = await e.ok('post', 'inventario/bien', {
    nombre: 'Cuaderno',
    tipo: 'MERCADERIA',
    controla_inventario_loteable: true,
  });
  expect(bien.sku).toMatch(/^P-\d{5}$/);
  const lote = () =>
    e.sql(
      `INSERT INTO inventario.bien_lote (id_bien, fecha_compra, cantidad_compra)
       VALUES ($1, '2027-03-02', 1) RETURNING lote_codigo`,
      [bien.id_bien],
    );
  expect((await lote())[0].lote_codigo).toBe('20270302-1');
  expect((await lote())[0].lote_codigo).toBe('20270302-2');
});

it('la cuenta continúa la numeración de su grupo, contando las inactivas', async () => {
  const id_grupo_cuenta = await grupo('1.1.01');
  const [{ mayor }] = await e.sql(
    `SELECT max(right(codigo, 3)::int) AS mayor FROM contabilidad.cuenta WHERE codigo ~ '^1\\.1\\.01\\.[0-9]{3}$'`,
  );
  const codigo = (mas: number) => `1.1.01.${String(Number(mayor) + mas).padStart(3, '0')}`;
  const primera = await e.ok('post', 'contabilidad/cuenta', { nombre_cuenta: 'Banco nuevo', id_grupo_cuenta });
  expect(primera.codigo).toBe(codigo(1));
  await e.sql(`UPDATE contabilidad.cuenta SET estado_registro = 'Inactivo' WHERE id_cuenta = $1`, [primera.id_cuenta]);
  const segunda = await e.ok('post', 'contabilidad/cuenta', { nombre_cuenta: 'Otro banco', id_grupo_cuenta });
  expect(segunda.codigo).toBe(codigo(2));
});

it('el grupo toma su lugar debajo del superior, con las cifras de su nivel', async () => {
  const crear = async (padre: string) =>
    (
      await e.ok('post', 'contabilidad/grupo-cuenta', {
        nombre: `Debajo de ${padre}`,
        tipo: 'BALANCE',
        sub_tipo: 'ACTIVO',
        id_parent: await grupo(padre),
      })
    ).codigo;
  const segundo = await crear('1');
  expect(segundo).toMatch(/^1\.[1-9]\d*$/);
  expect(await crear(segundo)).toBe(`${segundo}.01`);
  expect(await crear(segundo)).toBe(`${segundo}.02`);
});

it('sin grupo o sin superior, lo dice en el campo y no guarda nada', async () => {
  const total = () =>
    e.sql(`SELECT (SELECT count(*) FROM contabilidad.cuenta) c, (SELECT count(*) FROM contabilidad.grupo_cuenta) g`);
  const antes = await total();
  const cuenta = await e.llamar('post', 'contabilidad/cuenta', { nombre_cuenta: 'Suelta' });
  const suelto = await e.llamar('post', 'contabilidad/grupo-cuenta', {
    nombre: 'Suelto',
    tipo: 'BALANCE',
    sub_tipo: 'ACTIVO',
  });
  expect([cuenta.status, suelto.status]).toEqual([422, 422]);
  expect(JSON.stringify(cuenta.body)).toContain('Elige el grupo de la cuenta');
  expect(JSON.stringify(suelto.body)).toContain('Elige el grupo superior');
  expect(await total()).toEqual(antes);
});

it('veinte altas a la vez no repiten código', async () => {
  const id_grupo_cuenta = await grupo('5.4');
  const altas = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      e.llamar('post', 'contabilidad/cuenta', { nombre_cuenta: `A la vez ${i}`, id_grupo_cuenta }),
    ),
  );
  expect(altas.map(({ status }) => status)).toEqual(Array(20).fill(201));
  const codigos = altas.map(({ body }) => (body as Fila).data.codigo as string);
  expect(new Set(codigos).size).toBe(20);
});

it('un código que sí llega se respeta, y uno escrito a mano no estorba al automático', async () => {
  expect((await e.ok('post', 'infraestructura/sucursal', { nombre: 'A mano', codigo: 'SCZ-ESTE' })).codigo).toBe(
    'SCZ-ESTE',
  );
  const [{ id }] = await e.sql(`SELECT max(id_sucursal) + 2 AS id FROM infraestructura.sucursal`);
  await e.ok('post', 'infraestructura/sucursal', { nombre: 'Ocupa el siguiente', codigo: `SUC-${id}` });
  expect((await e.ok('post', 'infraestructura/sucursal', { nombre: 'Siguiente' })).codigo).toBe(`SUC-${id}-2`);
});

it('la importación acepta filas sin código', async () => {
  const id_grupo_cuenta = await grupo('5.3');
  const filas = await e.llamar('post', 'contabilidad/cuenta/batch', [
    { nombre_cuenta: 'Importada 1', id_grupo_cuenta },
    { nombre_cuenta: 'Importada 2', id_grupo_cuenta, codigo: '' },
  ]);
  expect(filas.status).toBeLessThan(300);
  const guardadas = await e.sql(`SELECT codigo FROM contabilidad.cuenta WHERE nombre_cuenta LIKE 'Importada %'`);
  expect(new Set(guardadas.map(({ codigo }) => codigo)).size).toBe(2);
  expect(guardadas.every(({ codigo }) => /^5\.3\.\d{3}$/.test(codigo))).toBe(true);
});

it('repetir la migración no cambia ningún código', async () => {
  const codigos = () => e.sql(`SELECT id_cuenta, codigo FROM contabilidad.cuenta ORDER BY 1`);
  const antes = await codigos();
  await e.sql(readFileSync(MIGRACION, 'utf8'));
  expect(await codigos()).toEqual(antes);
  expect((await e.ok('post', 'administracion/posicion', { nombre: 'Después' })).codigo).toMatch(/^CAR-\d+$/);
});
