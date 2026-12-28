import { hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';
import type { Fila } from '../etapa1/entorno';
import { abrirTienda, error, HOY, Tienda } from './caja';
import { crearUsuario } from './personas';

jest.setTimeout(240000);

let t: Tienda;
beforeAll(async () => {
  t = await abrirTienda('cierre_ajeno');
});
afterAll(() => t?.e.cerrar());

const hace = (dias: number) => hoyLaPaz(new Date(Date.now() - dias * 86_400_000));
const motivo = 'Dejó de trabajar aquí';
const cerrar = (cuerpo: Fila, usuario = t.contador) =>
  t.e.llamar('post', 'cierres-caja/cerrar', { motivo, ...cuerpo }, { usuario });
const irse = (id: number) =>
  t.e.sql(`UPDATE persona.persona_usuario SET estado_registro = 'Inactivo' WHERE id_persona = $1`, [id]);

it('contabilidad cierra la de quien ya no está, con motivo, y el check lo da otra persona', async () => {
  const seFue = await t.cajero();
  await t.vender(seFue, 80);
  const caja = { id_cajero: String(seFue), efectivo_contado: 80 };
  // Mientras pueda entrar, la de hoy la cierra su cajero.
  expect(error(await cerrar(caja))).toEqual([409, 'CAJERO_ACTIVO', 'id_cajero']);
  await irse(seFue);
  const [fila] = (await t.sinCerrar(`&id_cajero=${seFue}`)).body.data;
  expect(fila).toMatchObject({ fecha: HOY, cajero_de_baja: true });
  expect((await cerrar({ ...caja, motivo: '..' })).status).toBe(400);
  expect(error(await cerrar({ ...caja, efectivo_contado: 70 }))).toEqual([
    422,
    'DATO_OBLIGATORIO',
    'motivo_diferencia',
  ]);
  const cierre = await cerrar({ ...caja, efectivo_contado: 70, motivo_diferencia: 'Entregó diez de menos' });
  expect([cierre.status, cierre.body.data]).toEqual([
    201,
    expect.objectContaining({ id_cajero: String(seFue), diferencia: '-10.00', motivo_cierre_ajeno: motivo }),
  ]);
  expect(cierre.body.data.cerrado_por).toMatch(/\w/);
  expect((await t.sinCerrar(`&id_cajero=${seFue}`)).body.data).toEqual([]);
  expect(error(await cerrar(caja))).toEqual([409, 'CAJA_YA_CERRADA', 'fecha']);
  const { id_cierre } = cierre.body.data;
  const otra = await crearUsuario(t.e, ['CONTADOR']);
  for (const [quien, puede] of [
    [t.contador, false],
    [t.direccion, false],
    [otra, true],
  ] as const) {
    const una = await t.e.ok('get', `cierres-caja/${id_cierre}`, undefined, { usuario: quien });
    const { body } = await t.e.llamar('get', `cierres-caja?id_cajero=${seFue}`, undefined, { usuario: quien });
    expect([una.puede_revisar, body.data[0].puede_revisar]).toEqual([puede, puede]);
  }
  expect(error(await t.revisar(id_cierre))[1]).toBe('SEPARACION_DE_FUNCIONES');
  expect((await t.revisar(id_cierre, otra)).status).toBe(201);
});

it('dirección también; nunca la propia, ni quien solo mira', async () => {
  const seFue = await t.cajero();
  await t.vender(seFue, 5);
  await irse(seFue);
  const caja = { id_cajero: String(seFue), efectivo_contado: 5 };
  expect(error(await cerrar(caja, await crearUsuario(t.e, ['AUDITOR_LECTURA'])))[0]).toBe(403);
  expect((await cerrar(caja, await t.cajero())).status).toBe(403);
  expect((await cerrar(caja, t.direccion)).status).toBe(201);
  await t.vender(t.direccion, 9);
  const propia = await cerrar({ id_cajero: String(t.direccion), efectivo_contado: 9 }, t.direccion);
  expect(error(propia)).toEqual([403, 'SEPARACION_DE_FUNCIONES', 'id_cajero']);
});

it('sigue en la lista después de 31 días mientras tenga efectivo sin cerrar', async () => {
  const [conDinero, enCero] = [await t.cajero(), await t.cajero()];
  const dia = hace(45);
  await t.vender(conDinero, 30, 0, { fecha: dia });
  const id = await t.vender(enCero, 30, 0, { fecha: dia });
  await t.anular(id, { fecha_transaccion: dia });
  const deQuien = async () => ((await t.sinCerrar()).body.data as Fila[]).filter(({ fecha }) => fecha === dia);
  // Antes del primer cierre nadie cerraba: esos días no se reclaman.
  expect(await deQuien()).toEqual([]);
  const antes = await t.cajero();
  await t.vender(antes, 1, 0, { fecha: hace(50) });
  expect((await t.cerrar(antes, 1, { fecha: hace(50) })).status).toBe(201);
  expect((await deQuien()).map(({ id_cajero }) => id_cajero)).toEqual([String(conDinero)]);
  // Un día ya pasado lo puede cerrar contabilidad aunque su cajero siga.
  expect((await cerrar({ id_cajero: String(conDinero), fecha: dia, efectivo_contado: 30 })).status).toBe(201);
  expect(await deQuien()).toEqual([]);
});
