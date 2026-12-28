import type { Fila } from '../etapa1/entorno';
import { error } from '../etapa4/cobros';
import { abrirVentanilla, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('cobro_horas');
});
afterEach(async () => {
  await s.cuadra().finally(() => s.e.cerrar());
});

const motivo = 'Se muda de ciudad';
const pedir = (id_paquete: string, usuario = s.contador) => s.conta('horas-a-favor', { id_paquete, motivo }, usuario);
const pedido = async (id: string) => (await pedir(id)).body.data as Fila;
const resolver = (que: 'aprobar' | 'rechazar', { id, version_fila }: Fila, usuario = s.contador2) =>
  s.conta(`horas-a-favor/${String(id)}/${que}`, { version_fila }, usuario);
const aFavor = async (id = s.a) =>
  (await s.e.sql(`SELECT contabilidad.fn_saldo_a_favor($1, '2027-03-31')::numeric(12,2)::text AS saldo`, [id]))[0]
    .saldo;
/** Diez horas por Bs 350 con una clase de noventa minutos ya cerrada, con check o sin él. */
const usado = async (confirmada = true, venta: Fila = {}) => {
  const paquete = await s.vender(s.a, { minutos: 600, precio: '350.00', efectivo: '350.00', ...venta });
  const declarada = await s.dictar([{ id: s.a, minutos_paquete: 90 }]);
  if (confirmada) expect((await s.confirmar(declarada)).status).toBe(200);
  return { paquete, declarada };
};

it('lo libre pasa a su favor por lo que costó, con motivo y check de otro, y se devuelve en efectivo', async () => {
  const { paquete } = await usado();
  expect((await s.leer(`paquetes/${paquete.id}`)).acciones).toContain('PASAR_A_FAVOR');
  const documento = await pedido(paquete.id);
  // 510 de 600 minutos: los noventa usados costaron 52.50.
  expect(documento).toMatchObject({
    ...{ minutos: 510, valor: '297.50', estado: 'PROPUESTO', a_favor: null, motivo, acciones: [] },
    paquete: { id: paquete.id },
  });
  expect(documento.numero).toMatch(/^HF-/);
  // Pedirlo no quita nada: hasta el check, las horas siguen siendo suyas.
  expect(await s.leer(`paquetes/${paquete.id}`)).toMatchObject({
    disponibles: 510,
    horas_a_favor: { id: documento.id },
  });
  expect(await aFavor()).toBe('0.00');
  expect(error(await pedir(paquete.id))).toEqual([409, 'YA_EXISTE']);
  expect(error(await resolver('aprobar', documento, s.contador))[0]).toBe(403);
  const [fila] = (await s.leer('por-revisar?tipo=HORAS_A_FAVOR', s.contador2)).documentos;
  expect(fila).toMatchObject({
    id: documento.id,
    importe: '297.50',
    concepto: motivo,
    acciones: ['REVISAR', 'RECHAZAR'],
  });
  const check = { documentos: [{ tipo: 'HORAS_A_FAVOR', id: documento.id, version_fila: fila.version_fila }] };
  expect((await s.conta('por-revisar/check', check, s.contador2)).body.data).toMatchObject({ fallidos: [] });
  expect(await aFavor()).toBe('297.50');
  const quedo = await s.leer(`paquetes/${paquete.id}`);
  expect(quedo).toMatchObject({ estado: 'AGOTADO', usados: 90, vencidos: 0, a_favor: 510, disponibles: 0 });
  expect(quedo.kardex.at(-1)).toMatchObject({ tipo: 'A_FAVOR', minutos: 510, valor: '297.50' });
  const cuerpo = { importe: '297.50', motivo, fuera_de_caja: 'Lo entregó dirección' };
  expect((await s.conta(`deudas/${s.a}/devoluciones`, cuerpo)).status).toBe(201);
  expect(await aFavor()).toBe('0.00');
});

it('no toca lo reservado, y si algo cambió antes del check hay que pedirlo otra vez', async () => {
  const { paquete, declarada } = await usado(false);
  const documento = await pedido(paquete.id);
  expect(documento).toMatchObject({ minutos: 510, valor: '297.50' });
  await s.dictar([{ id: s.a, minutos_paquete: 60 }], { fecha: '2027-03-02', fin: '16:00' });
  const cambio = await resolver('aprobar', documento);
  expect(error(cambio)).toEqual([409, 'HORAS_CAMBIARON']);
  expect(cambio.body.error).toMatchObject({ minutos: 450 });
  expect((await resolver('rechazar', documento)).body.data).toMatchObject({ estado: 'RECHAZADO' });
  expect((await resolver('aprobar', await pedido(paquete.id))).body.data).toMatchObject({ a_favor: '262.50' });
  // Las reservadas siguen para su clase.
  expect((await s.confirmar(declarada)).status).toBe(200);
  expect(error(await pedir(paquete.id))).toEqual([409, 'PAQUETE_CERRADO']);
});

it('lo que todavía debe por el paquete baja primero', async () => {
  const { paquete } = await usado(true, { efectivo: '250.00', debe: '100.00' });
  expect((await resolver('aprobar', await pedido(paquete.id))).body.data).toMatchObject({
    ...{ valor: '297.50', a_deuda: '100.00', a_favor: '197.50' },
  });
  expect(await aFavor()).toBe('197.50');
  expect((await s.verCaja(`cobrar/alumnos/${s.a}`)).debe).toBe('0.00');
});

it('revertir su asiento le devuelve las horas; si ya usó ese dinero, no se puede', async () => {
  const { paquete } = await usado();
  const { id_asiento } = (await resolver('aprobar', await pedido(paquete.id))).body.data;
  const devolucion = (
    await s.conta(`deudas/${s.a}/devoluciones`, { importe: '10.00', motivo, fuera_de_caja: 'Lo entregó dirección' })
  ).body.data;
  const revertir = () => s.conta(`transaccion/${id_asiento}/revert`, { motivo }, s.contador2);
  expect((await revertir()).status).toBe(409);
  expect((await s.conta(`devoluciones/${devolucion.id}/anular`, { motivo })).status).toBe(200);
  expect((await revertir()).status).toBeLessThan(300);
  expect(await aFavor()).toBe('0.00');
  expect(await s.leer(`paquetes/${paquete.id}`)).toMatchObject({
    usados: 90,
    a_favor: 0,
    vencidos: 0,
    disponibles: 510,
  });
});

it('no se pide sin check de la venta, ni con una clase dada sin cerrar', async () => {
  const nuevo = await s.soloVender(s.a, { minutos: 90, precio: '90.00', efectivo: '90.00' });
  expect(error(await pedir(nuevo.id))).toEqual([409, 'PAQUETE_POR_CONFIRMAR']);
  const paquete = await s.vender(s.a, { minutos: 60, precio: '60.00', efectivo: '60.00' });
  await s.crear({ hora_inicio: '15:00', hora_fin: '16:30' });
  expect((await pedir(paquete.id)).status).toBe(201);
  await s.reloj('2027-03-01T17:00:00');
  const [{ id_horas_a_favor: id }] = await s.e.sql(`SELECT id_horas_a_favor FROM contabilidad.horas_a_favor`);
  expect(error(await resolver('aprobar', { id, version_fila: 1 }))).toEqual([409, 'CLASE_SIN_CERRAR']);
});

it('dos checks, o el check y una clase que las usa a la vez: esas horas salen una sola vez', async () => {
  const { paquete } = await usado();
  const documento = await pedido(paquete.id);
  const dos = await Promise.all([resolver('aprobar', documento), resolver('aprobar', documento)]);
  expect(dos.map(({ status }) => status).sort()).toEqual([200, 409]);
  expect(await aFavor()).toBe('297.50');
});
