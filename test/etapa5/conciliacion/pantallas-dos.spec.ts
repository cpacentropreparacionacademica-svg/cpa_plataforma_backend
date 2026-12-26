import { cuentaPorCodigo, unico } from '../../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../../etapa1/entorno';
import { crearUsuario } from '../../etapa2/personas';
import { crearPersonas, fijarHoy, Personas } from '../comun';
import * as c from './comun';

jest.setTimeout(300000);

const { CONC, QR, csv } = c;
let e: Entorno;
let p: Personas;
let cuenta: string;

beforeEach(async () => {
  fijarHoy('2026-08-10T10:00:00-04:00');
  e = await crearEntorno('conciliacion_pantallas_dos');
  p = await crearPersonas(e);
  cuenta = await c.crearCuentaBancaria(e, p.contador, [QR]);
});
afterEach(async () => {
  jest.useRealTimers();
  await e?.cerrar();
});
const enviar = (ruta: string, cuerpo: Fila) =>
  e.llamar('post', `${CONC}/${ruta}`, cuerpo, { usuario: p.contador, clave: unico('envio') });
const leer = (ruta: string): Promise<Fila> => e.ok('get', `${CONC}/cuentas/${cuenta}/${ruta}`);

it('con la columna buena, el cobro sale seguro', async () => {
  const alumno = await c.crearAlumno(e, 'Rosa', 'Quiroga Lima');
  const cobro = await c.cobrar(e, '2026-06-01', 40, alumno);
  await e.sql(`UPDATE contabilidad.transaccion SET glosa = glosa WHERE id_transaccion = $1`, [cobro]);
  const texto =
    'Fecha;Nro.;Nro. Doc.;Detalle;Importe;Saldo\n01/06/2026;1;7300451;QR;40;40\n02/06/2026;2;7300988;QR;5;45';
  await c.subir(e, cuenta, Buffer.from(texto), p.contador);
  expect((await c.movimientosDelBanco(e, cuenta)).map(({ referencia }) => referencia)).toEqual(['7300451', '7300988']);
});

it('una cuenta del banco no puede ser un edificio, una caja ni una cuenta por cobrar', async () => {
  const ofrecidas = ((await e.ok('get', `${CONC}/cuentas-contables`)) as Fila[]).map(({ codigo }) => codigo);
  expect(ofrecidas).toContain(c.BANCO);
  expect(ofrecidas.filter((codigo) => !codigo.startsWith('1.1.01.'))).toEqual([]);
  for (const codigo of ['1.2.01.001', '1.1.03.001', '1.1.01.001', '1.1.01.004', '4.1.01.001']) {
    const cuerpo = { nombre: c.nombreDeBanco(), cuentas: [String(await cuentaPorCodigo(e, codigo))] };
    const { status, body } = await e.llamar('post', `${CONC}/cuentas`, cuerpo, { usuario: p.contador });
    expect([codigo, status, body.error?.field]).toEqual([codigo, 422, 'cuentas']);
    expect(ofrecidas).not.toContain(codigo);
  }
  // «Caja de ahorro» sí es una cuenta de banco.
  await e.sql(
    `UPDATE contabilidad.cuenta SET nombre_cuenta = 'Caja de ahorro en bolivianos' WHERE codigo = '1.1.01.009'`,
  );
  await c.crearCuentaBancaria(e, p.contador, ['1.1.01.009']);
});

it('un cobro ya devuelto no se avisa como QR que no llegó', async () => {
  const alumno = await c.crearAlumno(e, 'Rosa', 'Quiroga Lima');
  const [anulado, devuelto] = [
    await c.cobrar(e, '2026-06-05', 40, alumno),
    await c.cobrar(e, '2026-06-06', 55, alumno),
  ];
  await c.cobrar(e, '2026-06-07', 70, alumno);
  await c.subir(e, cuenta, csv([['2026-06-01', '1', 'X', 5]]), p.contador, { hasta: '2026-07-31' });
  const pendientes = async () => ((await leer('avisos')) as Fila[]).map(({ libro }) => libro[0].importe).sort();
  expect(await pendientes()).toEqual(['40.00', '55.00', '70.00']);
  const envio = { usuario: p.contador, clave: unico('revertir') };
  await e.llamar('post', `contabilidad/transaccion/${anulado}/revert`, { motivo: 'Se devolvió' }, envio);
  await c.asentarDe(e, '2026-06-10', [[QR, -55], ['4.1.01.001', 55]], { id_cliente: alumno }); // prettier-ignore
  expect(await pendientes()).toEqual(['70.00']);
  // El que no se anuló solo se propone: lo decide una persona.
  const [propuesta] = (await leer('propuestas?vista=PROBABLE')).filas;
  expect(propuesta).toMatchObject({ tipo: 'ANULADO_EN_LIBRO', banco: [], empate: false });
  expect(propuesta.libro.map((l: Fila) => l.id_transaccion)).toContain(String(devuelto));
  const grupos = [{ banco: [], libro: propuesta.libro.map((l: Fila) => l.id) }];
  expect((await enviar(`cuentas/${cuenta}/emparejamientos`, { grupos })).status).toBe(201);
  expect(await pendientes()).toEqual(['70.00']);
});

it('lo confirmado junto se deshace junto, con motivo, y se olvida lo aprendido', async () => {
  const alumno = await c.crearAlumno(e, 'Rosa', 'Quiroga Lima');
  const dias = ['2026-06-01', '2026-06-02', '2026-06-03'];
  const cobros: string[] = [];
  for (const dia of dias) cobros.push(await c.movimientoDe(e, await c.cobrar(e, dia, 40, alumno)));
  await c.subir(e, cuenta, csv(dias.map((dia, i) => [dia, String(i), 'QR DE HUGO TERRAZAS BLANCO', 40])), p.contador);
  const banco = (await c.movimientosDelBanco(e, cuenta)).map(({ id }) => id);
  const emparejar = (indices: number[]) =>
    enviar(`cuentas/${cuenta}/emparejamientos`, {
      grupos: indices.map((i) => ({ banco: [banco[i]], libro: [cobros[i]] })),
    });
  const [uno, dos] = (await emparejar([0, 1])).body.data.ids;
  await emparejar([2]);
  expect((await leer('emparejamientos')).filas.map(({ del_lote }: Fila) => del_lote)).toEqual([1, 2, 2]);
  expect(await e.ok('get', `${CONC}/reglas`)).toMatchObject([{ veces: 3 }]);

  expect((await enviar(`emparejamientos/${uno}/deshacer-lote`, {})).status).toBe(400);
  const { status, body } = await enviar(`emparejamientos/${uno}/deshacer-lote`, { motivo: 'Eran de otra persona' });
  expect([status, body.data]).toEqual([201, { id_grupo: uno, deshechos: 2 }]);
  expect(await e.ok('get', `${CONC}/reglas`)).toMatchObject([{ veces: 1 }]);
  expect((await leer('emparejamientos')).filas).toMatchObject([{ del_lote: 1 }]);
  expect((await leer('emparejamientos?estado=DESHECHO')).filas).toMatchObject([
    { id_grupo: dos, motivo: 'Eran de otra persona', del_lote: 0 },
    { id_grupo: uno, motivo: 'Eran de otra persona' },
  ]);
  expect((await enviar(`emparejamientos/${dos}/deshacer-lote`, { motivo: 'Otra vez' })).body.error.code).toBe(
    'YA_DESHECHO',
  );
});

it('con un mes cerrado de por medio no se deshace nada del lote', async () => {
  const dias = ['2026-06-10', '2026-07-10'];
  const cobros: string[] = [];
  for (const dia of dias) cobros.push(await c.movimientoDe(e, await c.cobrar(e, dia, 40)));
  const datos = { desde: '2026-06-01', hasta: '2026-07-31' };
  await c.subir(e, cuenta, csv(dias.map((dia, i) => [dia, String(i), 'QR', 40])), p.contador, datos);
  const banco = (await c.movimientosDelBanco(e, cuenta)).map(({ id }) => id);
  const grupos = banco.map((id, i) => ({ banco: [id], libro: [cobros[i]] }));
  const { ids } = (await enviar(`cuentas/${cuenta}/emparejamientos`, { grupos })).body.data;
  const { huella } = await leer('resumen?mes=2026-06');
  expect((await enviar(`cuentas/${cuenta}/cerrar`, { mes: '2026-06', huella })).status).toBe(201);
  const { status, body } = await enviar(`emparejamientos/${ids[1]}/deshacer-lote`, { motivo: 'Eran de otra persona' });
  expect([status, body.error.code]).toEqual([409, 'CONCILIACION_CERRADA']);
  expect((await leer('emparejamientos')).filas).toHaveLength(2);
});

it('después de guardar un extracto, la base sabe cuánto hay que comparar', async () => {
  await e.db.transaction(async (manager) => {
    await manager.query(`SET LOCAL session_replication_role = replica`);
    await manager.query(
      `WITH t AS (INSERT INTO contabilidad.transaccion (fecha_transaccion, tipo_transaccion, glosa)
         SELECT DATE '2026-06-01', 'GENERAL', 'Cobro ' || n FROM generate_series(1, 3000) n RETURNING id_transaccion)
       INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber)
       SELECT t.id_transaccion, c.id_cuenta, x.debe, x.haber FROM t, (VALUES ('${QR}', 40, 0), ('4.1.01.001', 0, 40)) x(codigo, debe, haber)
         JOIN contabilidad.cuenta c USING (codigo)`,
    );
  });
  await c.subir(e, cuenta, csv([['2026-06-01', '1', 'X', 5]]), p.contador);
  const filas = await e.sql(
    `SELECT relname, reltuples::int AS n FROM pg_class WHERE oid IN ('contabilidad.transaccion'::regclass, 'contabilidad.transaccion_movimiento_cuenta'::regclass) ORDER BY 1`,
  );
  expect(filas.map(({ relname, n }) => [relname, n >= 3000])).toEqual([
    ['transaccion', true],
    ['transaccion_movimiento_cuenta', true],
  ]);
});

it('quien administra el plan de cuentas encuentra las inactivas y las reactiva; sin pedirlas, no salen', async () => {
  const contador = await crearUsuario(e, ['CONTADOR']);
  const ver = async (consulta: string, usuario = contador) =>
    (await e.llamar('get', `contabilidad/cuenta?limit=100&${consulta}`, undefined, { usuario })).body;
  const [{ todas, activas }] = await e.sql(
    `SELECT COUNT(*)::int AS todas, (COUNT(*) FILTER (WHERE estado_registro = 'Activo'))::int AS activas FROM contabilidad.cuenta`,
  );
  expect([(await ver('')).total, (await ver('includeInactive=false')).total]).toEqual([activas, activas]);
  expect((await ver('includeInactive=true')).total).toBe(todas);
  expect((await ver('includeInactive=true&estado_registro=Inactivo&search=Inactivo')).total).toBe(todas - activas);
  const { data } = await ver('includeInactive=true&search=COMISIÓN');
  expect(data.length).toBeGreaterThan(0);
  expect(data.every(({ nombre_cuenta }: Fila) => /comisi[oó]n/i.test(nombre_cuenta))).toBe(true);
  const inactiva = data.find(({ estado_registro }: Fila) => estado_registro === 'Inactivo');
  const ruta = `contabilidad/cuenta/${inactiva.id_cuenta}`;
  expect((await e.llamar('put', ruta, { estado_registro: 'Activo' }, { usuario: contador })).status).toBe(200);
  expect((await ver(`search=${encodeURIComponent(inactiva.nombre_cuenta)}`)).total).toBeGreaterThan(0);
});
