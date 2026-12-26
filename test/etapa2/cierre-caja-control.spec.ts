import { Fila } from '../etapa1/entorno';
import { abrirTienda, error, HOY, Tienda } from './caja';
import { crearUsuario } from './personas';

jest.setTimeout(240000);

let t: Tienda;

beforeAll(async () => {
  t = await abrirTienda('cierre_control');
});
afterAll(() => t?.e.cerrar());

describe('Control', () => {
  it('el cajero ve solo sus cierres; el t.contador, los de todos', async () => {
    const [ana, beto] = [await t.cajero(), await t.cajero()];
    await t.vender(ana, 10);
    await t.vender(beto, 20);
    const [deAna, deBeto] = [(await t.cerrar(ana, 10)).body.data, (await t.cerrar(beto, 20)).body.data];
    const ver = (ruta: string, usuario: number) => t.e.llamar('get', ruta, undefined, { usuario });
    expect((await ver('caja/cierres', ana)).body.data.map((c: Fila) => c.id_cierre)).toEqual([deAna.id_cierre]);
    expect((await ver(`caja/cierres/${deBeto.id_cierre}`, ana)).status).toBe(404);
    expect((await ver(`caja/cierres?id_cajero=${beto}`, ana)).status).toBe(400);
    expect((await ver('cierres-caja', ana)).status).toBe(403);
    expect((await t.revisar(deBeto.id_cierre, ana)).status).toBe(403);
    expect((await t.reabrir(deAna.id_cierre, ana)).status).toBe(403);

    const todos = await ver(`cierres-caja?desde=${HOY}&hasta=${HOY}&limit=100`, t.contador);
    const ids = todos.body.data.map((c: Fila) => c.id_cierre);
    expect(ids).toEqual(expect.arrayContaining([deAna.id_cierre, deBeto.id_cierre]));
    const suyo = await ver(`cierres-caja?id_cajero=${beto}&con_diferencia=false&requiere_revision=true`, t.contador);
    expect([suyo.body.total, suyo.body.data[0].cajero]).toEqual([1, 'CAJERO Prueba']);
    expect(error(await ver('cierres-caja?cajero=1', t.contador))).toEqual([400, 'PARAMETRO_INVALIDO', 'cajero']);
  });

  it('se revisa una vez, y otra si aparece algo después', async () => {
    const ana = await t.cajero();
    await t.vender(ana, 10);
    const { id_cierre: id } = (await t.cerrar(ana, 10)).body.data;
    expect((await t.revisar(id, t.contador, { nota: 'Conforme' })).body.data).toMatchObject({
      estado: 'REVISADO',
      revisado_por: 'CONTADOR Prueba',
      nota_revision: 'Conforme',
      requiere_revision: false,
    });
    expect(error(await t.revisar(id))).toEqual([409, 'CIERRE_YA_REVISADO', null]);
    await t.vender(ana, 5);
    const pendientes = await t.e.llamar('get', `cierres-caja?requiere_revision=true&id_cajero=${ana}`, undefined, {
      usuario: t.contador,
    });
    expect(pendientes.body.total).toBe(1);
    expect(error(await t.revisar(id, t.contador, { posteriores: 0 }))).toEqual([409, 'CIERRE_CAMBIO', 'posteriores']);
    expect((await t.revisar(id, t.contador, { posteriores: 1 })).body.data.requiere_revision).toBe(false);
  });

  it('se reabre con motivo; el nuevo cierre incluye todo y el anterior se conserva', async () => {
    const ana = await t.cajero();
    await t.vender(ana, 10);
    const viejo = (await t.cerrar(ana, 8, { motivo_diferencia: 'No encuentro dos' })).body.data;
    await t.vender(ana, 5);
    expect(error(await t.reabrir(viejo.id_cierre, t.direccion, ' '))).toEqual([400, 'DATO_INVALIDO', 'motivo']);
    expect((await t.reabrir(viejo.id_cierre, t.direccion)).body.data).toMatchObject({
      estado: 'REABIERTO',
      motivo_reapertura: 'Contó mal el efectivo',
      posteriores: 0,
      requiere_revision: false,
    });
    expect(error(await t.reabrir(viejo.id_cierre))).toEqual([409, 'CIERRE_REABIERTO', null]);
    expect(error(await t.revisar(viejo.id_cierre))).toEqual([409, 'CIERRE_REABIERTO', null]);
    const nuevo = (await t.cerrar(ana, 15)).body.data;
    expect([Number(nuevo.efectivo_esperado), nuevo.ventas, nuevo.numero === viejo.numero]).toEqual([15, 2, false]);
    const { data } = (await t.e.llamar('get', 'caja/cierres', undefined, { usuario: ana })).body;
    expect(data.map((c: Fila) => [c.estado, Number(c.efectivo_contado)])).toEqual([
      ['CERRADO', 15],
      ['REABIERTO', 8],
    ]);
  });

  it('nadie revisa ni reabre su propia caja, aunque tenga los dos roles', async () => {
    const ambos = await crearUsuario(t.e, ['CAJERO', 'CONTADOR', 'DIRECCION']);
    await t.vender(ambos, 10);
    const { id_cierre: id } = (await t.cerrar(ambos, 10)).body.data;
    expect(error(await t.revisar(id, ambos))).toEqual([403, 'SEPARACION_DE_FUNCIONES', null]);
    expect(error(await t.reabrir(id, ambos))).toEqual([403, 'SEPARACION_DE_FUNCIONES', null]);
    expect((await t.revisar(id)).status).toBe(201);
  });

  it('cada paso queda en la auditoría con quién lo hizo', async () => {
    const ana = await t.cajero();
    await t.vender(ana, 10);
    const { id_cierre: id } = (await t.cerrar(ana, 10)).body.data;
    await t.revisar(id);
    await t.reabrir(id, t.direccion);
    const filas = await t.e.sql(
      `SELECT accion, id_usuario FROM seguridad.auditoria
        WHERE tabla = 'contabilidad.cierre_caja' AND registro = $1 ORDER BY id_auditoria`,
      [String(id)],
    );
    expect(filas.map((f) => [f.accion, Number(f.id_usuario)])).toEqual([
      ['CREAR', ana],
      ['MODIFICAR', t.contador],
      ['MODIFICAR', t.direccion],
    ]);
  });
});
