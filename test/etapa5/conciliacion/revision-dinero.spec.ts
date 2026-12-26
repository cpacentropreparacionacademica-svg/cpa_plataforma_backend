import { readFileSync } from 'fs';
import path from 'path';
import { cuentaPorCodigo, unico } from '../../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../../etapa1/entorno';
import { crearPersonas, fijarHoy, Personas } from '../comun';
import * as c from './comun';

jest.setTimeout(300000);

const { CONC, QR, csv } = c;
let e: Entorno;
let p: Personas;
let otro: number;
let cuenta: string;
const por = (usuario = p.contador) => ({ usuario, clave: unico('envio') });

beforeEach(async () => {
  fijarHoy('2026-08-10T10:00:00-04:00');
  e = await crearEntorno('conciliacion_revision');
  p = await crearPersonas(e);
  otro = (await crearPersonas(e)).contador;
  cuenta = await c.crearCuentaBancaria(e, p.contador, [QR]);
});
afterEach(async () => {
  await cuadra();
  jest.useRealTimers();
  await e?.cerrar();
});

const resumen = (mes = '2026-06'): Promise<Fila> => e.ok('get', `${CONC}/cuentas/${cuenta}/resumen?mes=${mes}`);
const enviar = (ruta: string, cuerpo: Fila, usuario?: number) =>
  e.llamar('post', `${CONC}/${ruta}`, cuerpo, por(usuario));
const emparejar = (banco: string[], libro: string[], usuario?: number) =>
  enviar(`cuentas/${cuenta}/emparejamientos`, { grupos: [{ banco, libro }] }, usuario);
const guardarExtracto = async (archivo: Buffer, usuario = p.contador, datos: Fila = {}) => {
  const { huella } = await c.previa(e, cuenta, archivo, usuario, datos);
  return c.enviar(e, `cuentas/${cuenta}/extractos`, archivo, { huella, ...datos }, por(usuario));
};
const centimos = (texto: string | null) => Math.round(Number(texto) * 100);

/** Pase lo que pase: el resumen cuadra al centavo, cada grupo suma igual y el libro está balanceado. */
async function cuadra(): Promise<void> {
  for (const mes of ['2026-05', '2026-06', '2026-07', '2026-08']) {
    const r = await resumen(mes);
    if (r.saldo_banco === null) continue;
    const libro = centimos(r.saldo_libro) - centimos(r.diferencia_inicial);
    expect([mes, centimos(r.saldo_banco) + centimos(r.en_transito) - centimos(r.sin_registrar)]).toEqual([mes, libro]);
  }
  const [malos] = await e.sql(`SELECT
    (SELECT COUNT(*)::int FROM (SELECT i.id_grupo FROM contabilidad.conciliacion_item i LEFT JOIN contabilidad.movimiento_banco b USING (id_movimiento_banco)
       LEFT JOIN contabilidad.transaccion_movimiento_cuenta l ON l.id_movimiento = i.id_movimiento WHERE i.vigente
      GROUP BY 1 HAVING COALESCE(SUM(b.importe), 0) <> COALESCE(SUM(l.debe - l.haber), 0)) x) AS grupos,
    (SELECT COUNT(*)::int FROM (SELECT id_transaccion FROM contabilidad.transaccion_movimiento_cuenta GROUP BY 1 HAVING SUM(debe) <> SUM(haber)) x) AS asientos`);
  expect(malos).toEqual({ grupos: 0, asientos: 0 });
}

describe('Punto de partida', () => {
  it('anular el extracto que lo corrió hacia atrás lo devuelve a donde estaba', async () => {
    await c.subir(e, cuenta, csv([['2026-07-01', '900001', 'B', 40]], 180), p.contador);
    const mayo = await c.subir(e, cuenta, csv([['2026-06-01', '900002', 'A', 80]], 100), p.contador);
    expect((await enviar(`extractos/${mayo.id_extracto}/anular`, { motivo: 'Era de otra cuenta' })).status).toBe(201);
    const [detalle] = (await e.ok('get', `${CONC}/cuentas`)) as Fila[];
    expect(detalle).toMatchObject({ desde: '2026-07-01', saldo_inicial: '180.00' });
    expect((await resumen('2026-07')).saldo_banco).toBe('220.00');
  });

  it('no lo devuelve si algo conciliado del libro quedaría antes de empezar', async () => {
    const cobro = await c.movimientoDe(e, await c.cobrar(e, '2026-06-30', 40));
    await c.subir(e, cuenta, csv([['2026-07-01', '900001', 'B', 40]], 180), p.contador);
    const junio = await c.subir(e, cuenta, csv([['2026-06-01', '900002', 'A', 80]], 100), p.contador);
    const julio = (await c.movimientosDelBanco(e, cuenta)).find(({ fecha }) => fecha === '2026-07-01');
    expect((await emparejar([julio?.id], [cobro])).status).toBe(201);
    const anulado = await enviar(`extractos/${junio.id_extracto}/anular`, { motivo: 'Era de otra cuenta' });
    expect([anulado.status, anulado.body.error.code]).toEqual([409, 'EXTRACTO_EN_USO']);
  });
});

describe('Dos personas a la vez', () => {
  it('dos extractos que se pisan guardan cada movimiento una vez y los pagos iguales reales, todos', async () => {
    const pagos: c.FilaBanco[] = [
      ['2026-06-01', '700001', 'QR', 40],
      ['2026-06-02', '700002', 'QR', 40],
      ['2026-06-02', '700002', 'QR', 40],
      ['2026-06-03', '', 'QR', 40],
      ['2026-06-03', '', 'QR', 40],
      ['2026-06-04', '700003', 'QR', 80],
    ];
    const saldoAntesDe = (n: number) => pagos.slice(0, n).reduce((a, f) => a + f[3], 0);
    const [a, b] = [csv(pagos.slice(0, 5)), csv(pagos.slice(2), saldoAntesDe(2))];
    const [va, vb] = [await c.previa(e, cuenta, a, p.contador), await c.previa(e, cuenta, b, otro)];
    const subir = (archivo: Buffer, { huella }: Fila, usuario: number) =>
      c.enviar(e, `cuentas/${cuenta}/extractos`, archivo, { huella }, por(usuario));
    const estados = (await Promise.all([subir(a, va, p.contador), subir(b, vb, otro)])).map(({ status }) => status);
    // El que llegó segundo vio una vista previa vieja: tiene que mirarla otra vez.
    expect(estados.sort()).toEqual([201, 409]);
    for (const archivo of [a, b, a, b]) expect((await guardarExtracto(archivo)).status).toBe(201);
    expect((await c.movimientosDelBanco(e, cuenta)).map(({ importe }) => importe)).toEqual([40, 40, 40, 40, 40, 80]);
    expect((await resumen()).saldo_banco).toBe('280.00');
  });

  it('un movimiento del banco no se concilia, se asienta y se empareja a la vez', async () => {
    const cobro = await c.movimientoDe(e, await c.cobrar(e, '2026-06-01', 40));
    await c.subir(e, cuenta, csv([['2026-06-01', '700001', 'QR', 40]]), p.contador);
    const [{ id }] = await c.movimientosDelBanco(e, cuenta);
    const id_cuenta = String(await cuentaPorCodigo(e, '4.1.01.001'));
    const asentar = (usuario: number) =>
      enviar(`cuentas/${cuenta}/asientos`, { asientos: [{ banco: [id], clase: 'OTRO', id_cuenta }] }, usuario);
    const antes = (await e.sql(`SELECT COUNT(*)::int AS n FROM contabilidad.transaccion`))[0].n;
    const intentos = await Promise.all([
      emparejar([id], [cobro]),
      asentar(otro),
      emparejar([id], [cobro], otro),
      asentar(p.contador),
    ]);
    expect(intentos.map(({ status }) => status).sort()).toEqual([201, 409, 409, 409]);
    const asento = [1, 3].some((i) => intentos[i].status === 201);
    const despues = (await e.sql(`SELECT COUNT(*)::int AS n FROM contabilidad.transaccion`))[0].n;
    expect(despues - antes).toBe(asento ? 1 : 0);
  });

  it('deshacer dos veces, y cerrar mientras se deshace, deja un solo resultado', async () => {
    const cobro = await c.movimientoDe(e, await c.cobrar(e, '2026-06-01', 40));
    await c.subir(e, cuenta, csv([['2026-06-01', '700001', 'QR', 40]]), p.contador, { hasta: '2026-06-30' });
    const [{ id }] = await c.movimientosDelBanco(e, cuenta);
    const [grupo] = (await emparejar([id], [cobro])).body.data.ids;
    const { huella } = await resumen();
    const deshacer = (usuario: number) => enviar(`emparejamientos/${grupo}/deshacer`, { motivo: 'No era' }, usuario);
    const [cierre, ...deshechos] = await Promise.all([
      enviar(`cuentas/${cuenta}/cerrar`, { mes: '2026-06', huella }),
      deshacer(p.contador),
      deshacer(otro),
    ]);
    const bien = deshechos.filter(({ status }) => status === 201).length;
    expect(bien).toBe(cierre.status === 201 ? 0 : 1);
    const [{ vigentes }] = await e.sql(
      `SELECT COUNT(*)::int AS vigentes FROM contabilidad.conciliacion_item WHERE vigente`,
    );
    expect(vigentes).toBe(cierre.status === 201 ? 2 : 0);
  });
});

describe('Lo que nace de la conciliación', () => {
  it('no asienta en un mes contable cerrado, y revertirlo deja a la vista lo que falta', async () => {
    await c.subir(e, cuenta, csv([['2026-06-30', '55', 'COMISION', -15]], 100), p.contador);
    const [{ id }] = await c.movimientosDelBanco(e, cuenta);
    const id_cuenta = String(await cuentaPorCodigo(e, '5.6.002'));
    const asientos = [{ banco: [id], clase: 'COMISION', id_cuenta }];
    await e.sql(
      `INSERT INTO contabilidad.periodo_contable (codigo, anio, mes, fecha_inicio, fecha_fin, estado, fecha_cierre, id_usuario_cierre)
       VALUES ('2026-06', 2026, 6, '2026-06-01', '2026-06-30', 'CERRADO', now(), 1) ON CONFLICT DO NOTHING`,
    );
    const cerrado = await enviar(`cuentas/${cuenta}/asientos`, { asientos });
    expect([cerrado.status, cerrado.body.error.code, cerrado.body.error.index]).toEqual([409, 'PERIODO_CERRADO', 0]);
    expect(await e.sql(`SELECT 1 FROM contabilidad.conciliacion_regla`)).toEqual([]);

    const hecho = await enviar(`cuentas/${cuenta}/asientos`, { asientos: [{ ...asientos[0], fecha: '2026-07-01' }] });
    expect(hecho.status).toBe(201);
    expect(await resumen()).toMatchObject({ sin_registrar: '-15.00' });
    expect(await resumen('2026-07')).toMatchObject({ sin_registrar: '0.00', en_transito: '0.00' });
    const [asiento] = hecho.body.data.id_transacciones;
    const revertido = await e.llamar(
      'post',
      `contabilidad/transaccion/${asiento}/revert`,
      { motivo: 'Cuenta equivocada', fecha: '2026-07-02' },
      por(),
    );
    expect(revertido.status).toBeLessThan(300);
    const libro = (await e.ok('get', `${CONC}/cuentas/${cuenta}/propuestas?vista=SIN_PAREJA_LIBRO`)).filas;
    expect(libro).toMatchObject([{ importe: '15.00' }]);
  });
});

describe('Lo aprendido por error', () => {
  it('no vuelve seguro un cobro que el banco desmiente, y al deshacer se olvida', async () => {
    const [ana, beto] = [await c.crearAlumno(e, 'Ana', 'Roca Peña'), await c.crearAlumno(e, 'Beto', 'Lima Cruz')];
    const equivocado = await c.movimientoDe(e, await c.cobrar(e, '2026-06-01', 40, beto));
    await c.subir(e, cuenta, csv([['2026-06-01', '1', 'QR DE HUGO TERRAZAS', 40]]), p.contador);
    const [{ id }] = await c.movimientosDelBanco(e, cuenta);
    const [grupo] = (await emparejar([id], [equivocado])).body.data.ids;
    await enviar(`emparejamientos/${grupo}/deshacer`, { motivo: 'Era de Ana' });
    expect(await e.ok('get', `${CONC}/reglas`)).toEqual([]);
    const bueno = await c.movimientoDe(e, await c.cobrar(e, '2026-06-01', 40, ana));
    await emparejar([id], [bueno]);
    expect(await e.ok('get', `${CONC}/reglas`)).toMatchObject([{ persona: 'Ana Roca Peña', veces: 1 }]);
    expect(
      await e.sql(`SELECT 1 FROM contabilidad.transaccion WHERE sub_tipo_transaccion = 'CONCILIACION_BANCARIA'`),
    ).toEqual([]);
  });
});

it('repetir las migraciones con extractos, parejas, reglas y un mes cerrado no cambia nada', async () => {
  const ana = await c.crearAlumno(e, 'Ana', 'Roca Peña');
  const cobro = await c.movimientoDe(e, await c.cobrar(e, '2026-06-01', 40, ana));
  const archivo = csv([['2026-06-01', '700001', 'QR DE HUGO TERRAZAS', 40]]);
  await c.subir(e, cuenta, archivo, p.contador, { hasta: '2026-06-30' });
  const [{ id }] = await c.movimientosDelBanco(e, cuenta);
  expect((await emparejar([id], [cobro])).status).toBe(201);
  expect((await enviar(`cuentas/${cuenta}/cerrar`, { mes: '2026-06', huella: (await resumen()).huella })).status).toBe(
    201,
  );
  const tablas = [
    'cuenta_bancaria',
    'extracto_bancario',
    'movimiento_banco',
    'conciliacion_grupo',
    'conciliacion_item',
  ];
  const foto = () =>
    Promise.all(
      [...tablas, 'conciliacion_regla', 'conciliacion_cierre', 'transaccion_movimiento_cuenta'].map((tabla) =>
        e.sql(`SELECT to_jsonb(t) AS fila FROM contabilidad.${tabla} t ORDER BY to_jsonb(t)::text`),
      ),
    );
  const antes = await foto();
  expect(antes.every((filas) => filas.length > 0)).toBe(true);
  for (const nombre of [
    '084_conciliacion_bancaria',
    '085_reglas_de_la_conciliacion',
    '086_permisos_de_la_conciliacion',
    '087_banco_y_lotes_de_la_conciliacion',
  ]) {
    const sql = readFileSync(path.resolve(__dirname, '../../../docs/db/migrations', `${nombre}.sql`), 'utf8');
    await e.db.transaction((manager) => manager.query(sql));
  }
  expect(await foto()).toEqual(antes);
});
