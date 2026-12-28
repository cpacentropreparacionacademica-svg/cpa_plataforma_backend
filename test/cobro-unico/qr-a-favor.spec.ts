import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { REGLAS } from './reglas';
import { abrirVentanilla, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

const motivo = 'Se arrepintió';
let s: Ventanilla;
let otro: number;
beforeAll(async () => {
  s = await abrirVentanilla('qr_a_favor');
  otro = await crearUsuario(s.e, ['CONTADOR']);
});
afterEach(async () => {
  await s.cuadra();
  for (const [regla, consulta] of Object.entries(REGLAS)) expect([regla, await s.e.sql(consulta)]).toEqual([regla, []]);
});
afterAll(() => s?.e.cerrar());

const qr = (importe: string, referencia_qr: string, qr_total?: string) => ({ qr: importe, referencia_qr, qr_total });
/** El cobro que nació al anular, como lo ve la base. */
const queda = async (numero: string): Promise<Fila> =>
  (
    await s.e.sql(
      `SELECT id_cobro::text AS id, id_estudiante::text AS alumno, estado, qr::text, efectivo::text, id_tienda, fecha::text
         FROM contabilidad.cobro_caja WHERE observacion LIKE '%' || $1`,
      [numero],
    )
  )[0];
const banco = () => s.saldo('1.1.01.02.001').catch(() => null);

it('un producto pagado por QR: queda a su favor, con el check de otro, y de ahí se devuelve en efectivo', async () => {
  const bien = await s.producto(5);
  const renglones = [{ tipo: 'PRODUCTO', id_bien: bien, cantidad: '2' }];
  const cobro = await s.cobrarOk({ id_estudiante: s.a, renglones, ...qr('24.00', 'QR-UNO') });
  expect((await s.revisar(cobro.id)).status).toBe(200);
  const antes = await banco();
  const anulado = await s.conta(`cobros/${cobro.id}/anular`, { motivo, qr_a_favor: true });
  expect([anulado.status, anulado.body.data.estado]).toEqual([200, 'ANULADO']);
  expect(anulado.body.data.saldo).toMatchObject({ a_favor: '0.00', a_favor_por_revisar: '24.00' });
  const nuevo = await queda(cobro.numero);
  expect(nuevo).toMatchObject({ alumno: s.a, estado: 'POR_REVISAR', qr: '24.00', efectivo: '0.00', id_tienda: null });
  // Ese comprobante sigue tomado: nadie más lo puede usar.
  const otra = { id_estudiante: s.b, renglones: [{ tipo: 'ANTICIPO', importe: '24.00' }], ...qr('24.00', 'QR-UNO') };
  expect(error(await s.cobrar(otra))[0]).toBe(409);
  expect(error(await s.revisar(nuevo.id))).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
  expect((await s.revisar(nuevo.id, {}, otro)).status).toBe(200);
  expect(await banco()).toBe(antes);
  const efectivo = await s.enCaja();
  const devuelve = { importe: '24.00', motivo, fuera_de_caja: 'Lo entregó Dirección' };
  expect((await s.conta(`deudas/${s.a}/devoluciones`, devuelve)).status).toBe(201);
  expect(await s.enCaja()).toEqual(efectivo);
});

it('sin el check, lo mismo; el cajero también con lo suyo, y solo vuelve la parte por QR', async () => {
  const cuerpo = {
    ...{ id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '50.00' }], efectivo: '20.00' },
    ...qr('30.00', 'QR-DOS', '100.00'),
  };
  const antes = await s.enCaja();
  const { id, numero, version_fila } = await s.cobrarOk(cuerpo);
  const anulado = await s.caja(`cobros/${id}/anular`, { version_fila, motivo, qr_a_favor: true });
  expect(anulado.status).toBe(200);
  expect(await s.enCaja()).toEqual(antes);
  expect(await queda(numero)).toMatchObject({ qr: '30.00', efectivo: '0.00', estado: 'POR_REVISAR' });
  // De ese pago todavía quedan 70 para otro.
  const resto = { id_estudiante: s.b, renglones: [{ tipo: 'ANTICIPO', importe: '70.00' }], ...qr('70.00', 'QR-DOS') };
  expect((await s.cobrar(resto)).status).toBe(201);
});

it('sin QR o sin alumno no hay qué dejar, y no se anula', async () => {
  const bien = await s.producto(5);
  const enEfectivo = { id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '5.00' }], efectivo: '5.00' };
  const deNadie = { renglones: [{ tipo: 'PRODUCTO', id_bien: bien, cantidad: '1' }], ...qr('12.00', 'QR-TRES') };
  for (const cuerpo of [enEfectivo, deNadie]) {
    const { id } = await s.cobrarOk(cuerpo);
    const pide = await s.conta(`cobros/${id}/anular`, { motivo, qr_a_favor: true });
    expect([...error(pide), pide.body.error.field]).toEqual([422, 'REGLA_NO_CUMPLIDA', 'qr_a_favor']);
    expect((await s.leer(`cobros/${id}`)).estado).toBe('POR_REVISAR');
  }
});

it('un paquete, con y sin confirmar, y un recibo de deuda', async () => {
  for (const confirma of [false, true]) {
    const cuerpo = { id_estudiante: s.b, id_paquete: await s.paquete(1, 50), ...qr('50.00', `QR-PAQUETE-${confirma}`) };
    const paquete = await s.e.ok('post', 'contabilidad/paquetes', cuerpo, { usuario: s.cajero, clave: clave() });
    if (confirma) expect((await s.confirmarPaquete(paquete as never)).status).toBe(200);
    expect((await s.conta(`paquetes/${paquete.id}/anular`, { motivo, qr_a_favor: true })).status).toBe(200);
    expect(await queda(paquete.numero)).toMatchObject({ alumno: s.b, qr: '50.00' });
  }
  await s.deber(s.a);
  const recibo = await s.conta(`deudas/${s.a}/cobros`, qr('105.00', 'QR-RECIBO'));
  expect(recibo.status).toBe(201);
  const { id, numero } = recibo.body.data;
  expect((await s.conta(`recibos/${id}/anular`, { motivo, qr_a_favor: true })).status).toBe(200);
  expect(await queda(numero)).toMatchObject({ alumno: s.a, qr: '105.00' });
});
