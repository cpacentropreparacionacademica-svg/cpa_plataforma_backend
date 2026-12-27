import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { fijarHoy } from '../etapa5/comun';
import { REGLAS } from './reglas';
import { abrirVentanilla, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

const motivo = 'De prueba';
const [HOY, OTRO_DIA] = ['2027-03-02', '2027-03-10'];
let s: Ventanilla;
let quienSeFue: number;
/** El día, para la base y para el servidor. */
const es = async (dia: string) => {
  fijarHoy(`${dia}T09:00:00-04:00`);
  await s.reloj(`${dia}T09:00:00`);
};
beforeEach(async () => {
  s = await abrirVentanilla('cobro_de_que_caja');
  quienSeFue = await crearUsuario(s.e, ['CAJERO']);
  await es(HOY);
});
afterEach(async () => {
  try {
    await s.cuadra();
    for (const [regla, consulta] of Object.entries(REGLAS))
      expect([regla, await s.e.sql(consulta)]).toEqual([regla, []]);
  } finally {
    jest.useRealTimers();
    await s.e.cerrar();
  }
});

const anticipo = (importe: string, mas: Fila = {}) => ({
  ...{ id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe }], efectivo: importe, es_otra: true },
  ...mas,
});
const cobrado = async (importe: string, quien = quienSeFue, mas: Fila = {}) => {
  const cobro = await s.cobrarOk(anticipo(importe, mas), quien);
  expect((await s.revisar(cobro.id)).status).toBe(200);
  return cobro;
};
const cerrar = (cajero: number, efectivo_contado: number) =>
  s.e.llamar('post', 'caja/cierres', { efectivo_contado }, { usuario: cajero, clave: clave() });
const tienda = async () =>
  String((await s.e.sql(`SELECT id_tienda FROM infraestructura.tienda ORDER BY id_tienda LIMIT 1`))[0].id_tienda);
const de = async (cajero: number) => ({ caja: { id_cajero: String(cajero), id_tienda: await tienda() } });
const sinCerrar = async () =>
  (await s.e.ok('get', 'cierres-caja/sin-cerrar', undefined, { usuario: s.contador })) as unknown as Fila[];
const devolver = (importe: string, salida: Fila = {}) =>
  s.conta(`deudas/${s.a}/devoluciones`, { importe, motivo, es_otra: true, ...salida });

describe('Devolver su saldo', () => {
  it('sale de la caja que se elige, y el cajero cierra sin faltante', async () => {
    await cobrado('60.00', s.cajero);
    const pide = await devolver('60.00');
    expect(error(pide)).toEqual([422, 'ELIGE_LA_CAJA']);
    expect(pide.body.error).toMatchObject({ field: 'caja', efectivo: '60.00', cajas: [{ efectivo: '60.00' }] });
    const abiertas = await s.leer('cajas-abiertas');
    expect(abiertas).toEqual({ fecha: HOY, cajas: pide.body.error.cajas });
    const { status, body } = await devolver('60.00', await de(s.cajero));
    expect(status).toBe(201);
    expect(body.data).toMatchObject({ caja: { id_cajero: String(s.cajero) }, fuera_de_caja: null });
    expect(await s.enCaja()).toEqual({ efectivo: '0.00', qr: '0.00' });
    expect((await cerrar(s.cajero, 0)).status).toBe(201);
    // Anularla lo devuelve a esa caja.
    expect((await s.conta(`devoluciones/${body.data.id}/anular`, { motivo })).status).toBe(200);
    expect(await s.enCaja()).toEqual({ efectivo: '60.00', qr: '0.00' });
  });

  it('o se dice por qué no salió de ninguna; ni las dos cosas, ni una cerrada, ni una sin abrir', async () => {
    await cobrado('60.00', s.cajero);
    const hecha = await devolver('10.00', { fuera_de_caja: 'La entregó dirección' });
    expect(hecha.body.data).toMatchObject({ caja: null, fuera_de_caja: 'La entregó dirección' });
    expect(await s.enCaja()).toEqual({ efectivo: '60.00', qr: '0.00' });
    const caja = await de(s.cajero);
    expect(error(await devolver('10.00', { ...caja, fuera_de_caja: motivo }))).toEqual([422, 'REGLA_NO_CUMPLIDA']);
    expect(error(await devolver('10.00', { fuera_de_caja: 'a' }))[0]).toBe(400);
    expect(error(await devolver('10.00', await de(s.cajero2)))).toEqual([409, 'CAJA_NO_ABIERTA']);
    expect((await cerrar(s.cajero, 60)).status).toBe(201);
    expect(error(await devolver('10.00', caja))).toEqual([409, 'CAJA_NO_ABIERTA']);
    expect((await s.leer('cajas-abiertas')).cajas).toEqual([]);
  });

  it('a la vez que esa caja se cierra: o entra en el cierre, o ya no se puede elegir', async () => {
    await cobrado('60.00', s.cajero);
    const caja = await de(s.cajero);
    const [devolucion, cierre] = await Promise.all([devolver('60.00', caja), cerrar(s.cajero, 60)]);
    const codigos = [devolucion, cierre].map(({ status, body }) => (status < 300 ? 'ok' : body.error.code));
    // Quien llegó antes: con la devolución dentro se esperaban 0, y hay que explicar los 60.
    expect([
      ['ok', 'DATO_OBLIGATORIO'],
      ['CAJA_NO_ABIERTA', 'ok'],
    ]).toContainEqual(codigos);
  });
});

describe('Anular lo que cobró alguien otro día', () => {
  const alCaboDeUnosDias = async () => {
    expect((await cerrar(quienSeFue, 100)).status).toBe(201);
    await s.e.sql(`UPDATE persona.persona_usuario SET estado_registro = 'Inactivo' WHERE id_persona = $1`, [
      quienSeFue,
    ]);
    await es(OTRO_DIA);
  };

  it.each(['anular', 'revertir'])('con %s, no abre una caja a quien ya no trabaja: sale de la de hoy', async (via) => {
    const cobro = await cobrado('100.00');
    await alCaboDeUnosDias();
    await s.cobrarOk({ ...anticipo('150.00'), id_estudiante: s.b });
    const [{ asiento }] = await s.e.sql(
      `SELECT id_transaccion::text AS asiento FROM contabilidad.cobro_caja WHERE id_cobro = $1`,
      [cobro.id],
    );
    const ruta = via === 'anular' ? `cobros/${cobro.id}/anular` : `transaccion/${asiento}/revert`;
    expect(error(await s.conta(ruta, { motivo }))).toEqual([422, 'ELIGE_LA_CAJA']);
    expect(await s.leer(`cobros/${cobro.id}`)).toMatchObject({ estado: 'REVISADO' });
    expect((await s.conta(ruta, { motivo, ...(await de(s.cajero)) })).status).toBeLessThan(300);
    expect(await s.enCaja()).toEqual({ efectivo: '50.00', qr: '0.00' });
    expect(await s.enCaja(quienSeFue)).toEqual({ efectivo: '100.00', qr: '0.00' });
    expect((await sinCerrar()).map(({ id_cajero }) => Number(id_cajero))).toEqual([s.cajero]);
  });

  it('lo pagado por QR no sale de ningún cajón: no pregunta nada', async () => {
    const cobro = await cobrado('100.00', quienSeFue, { efectivo: '0.00', qr: '100.00', referencia_qr: 'QR-77' });
    expect((await cerrar(quienSeFue, 0)).status).toBe(201);
    await es(OTRO_DIA);
    expect((await s.conta(`cobros/${cobro.id}/anular`, { motivo })).status).toBe(200);
    expect(await sinCerrar()).toEqual([]);
  });

  it('una parte en cada medio: solo el efectivo sale de la caja; o de ninguna, con su motivo', async () => {
    const mixto = { efectivo: '100.00', qr: '40.00', referencia_qr: 'QR-78' };
    const cobro = await cobrado('140.00', quienSeFue, mixto);
    await alCaboDeUnosDias();
    const pide = await s.conta(`cobros/${cobro.id}/anular`, { motivo });
    expect(pide.body.error).toMatchObject({ code: 'ELIGE_LA_CAJA', efectivo: '100.00', cajas: [] });
    const fuera_de_caja = 'Lo entregó dirección';
    expect((await s.conta(`cobros/${cobro.id}/anular`, { motivo, fuera_de_caja })).status).toBe(200);
    expect(await sinCerrar()).toEqual([]);
  });

  it('un paquete vendido por contabilidad, sin caja, no pregunta; el del mismo día sale de donde entró', async () => {
    const paquete = await s.vender(s.a, { minutos: 60, precio: '50.00', efectivo: '50.00' });
    const cobro = await cobrado('30.00', s.cajero);
    expect((await s.conta(`cobros/${cobro.id}/anular`, { motivo })).status).toBe(200);
    expect(await s.enCaja()).toEqual({ efectivo: '0.00', qr: '0.00' });
    await es(OTRO_DIA);
    expect((await s.conta(`paquetes/${paquete.id}/anular`, { motivo })).status).toBe(200);
  });

  it('quien cobró y lo deshace antes del check lo saca de la suya', async () => {
    const { id, version_fila } = await s.cobrarOk(anticipo('100.00'));
    await es(OTRO_DIA);
    expect((await s.caja(`cobros/${id}/anular`, { motivo, version_fila })).status).toBe(200);
    expect(await s.enCaja()).toEqual({ efectivo: '0.00', qr: '0.00' });
  });
});
