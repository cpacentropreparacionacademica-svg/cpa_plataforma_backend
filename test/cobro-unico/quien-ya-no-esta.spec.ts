import { crearUsuario } from '../etapa2/personas';
import { error } from '../etapa4/cobros';
import { abrirVentanilla, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

let s: Ventanilla;
beforeAll(async () => {
  s = await abrirVentanilla('cobro_de_quien_no_esta');
});
afterEach(() => s.cuadra());
afterAll(() => s?.e.cerrar());

const motivo = 'Contó mal los billetes';
const pago = (efectivo: string, qr?: string) => ({
  efectivo,
  ...(qr && { qr, referencia_qr: 'QR-BAJA-1' }),
  renglones: [{ tipo: 'ANTICIPO', importe: (Number(efectivo) + Number(qr ?? 0)).toFixed(2) }],
});
const irse = (id: number) =>
  s.e.sql(`UPDATE persona.persona_usuario SET estado_registro = 'Inactivo' WHERE id_persona = $1`, [id]);
const corregir = async (id: string, cuerpo: object, usuario = s.contador) => {
  const { version_fila } = await s.leer(`cobros/${id}`);
  return s.caja(`cobros/${id}/corregir`, { version_fila, ...cuerpo }, usuario);
};
const observado = async (cajero: number, id_estudiante = s.a) => {
  const { id } = await s.cobrarOk({ id_estudiante, ...pago('80.00') }, cajero);
  expect((await s.conta(`cobros/${id}/observar`, { motivo })).status).toBe(200);
  return String(id);
};

it('lo observado de un cajero que se fue lo corrige contabilidad con motivo, y el check lo da otra persona', async () => {
  const cajero = await crearUsuario(s.e, ['CAJERO']);
  const id = await observado(cajero);
  // Mientras esté, lo corrige él.
  expect((await corregir(id, { ...pago('70.00'), motivo })).status).toBe(404);
  await s.reloj('2027-03-03T09:00:00');
  await irse(cajero);
  expect((await s.leer(`cobros/${id}`)).acciones).toContain('CORREGIR');
  expect(error(await corregir(id, pago('70.00')))).toEqual([400, 'DATO_OBLIGATORIO']);
  expect((await corregir(id, { ...pago('70.00'), motivo }, s.cajero2)).status).toBe(404);
  const { status, body } = await corregir(id, { ...pago('40.00', '35.00'), motivo });
  expect([status, body.data.estado, body.data.total]).toEqual([200, 'POR_REVISAR', '75.00']);
  // Su caja se queda como la dejó, y no se le abre otra.
  expect(await s.enCaja(cajero)).toEqual({ efectivo: '80.00', qr: '0.00' });
  expect(error(await s.revisar(id))).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
  const otro = await crearUsuario(s.e, ['CONTADOR']);
  expect((await s.revisar(id, { efectivo_recibido: '40.00' }, otro)).status).toBe(200);
  expect(await s.enCaja(cajero)).toEqual({ efectivo: '80.00', qr: '0.00' });
});

it('si su caja de hoy sigue abierta, la corrección entra ahí; lo que espera el check no se toca', async () => {
  const cajero = await crearUsuario(s.e, ['CAJERO']);
  const id = await observado(cajero, s.b);
  const { id: sinObservar } = await s.cobrarOk({ id_estudiante: s.b, ...pago('9.00') }, cajero);
  await irse(cajero);
  expect((await corregir(id, { ...pago('70.00'), motivo })).status).toBe(200);
  expect(await s.enCaja(cajero)).toEqual({ efectivo: '79.00', qr: '0.00' });
  expect(error(await corregir(sinObservar, { ...pago('8.00'), motivo }))).toEqual([409, 'TRANSICION_NO_PERMITIDA']);
});

it('una venta de paquete observada también se corrige otro día, esté o no quien la vendió', async () => {
  for (const [seVa, enCaja] of [
    [false, '40.00'],
    [true, '50.00'],
  ] as const) {
    const cajero = await crearUsuario(s.e, ['CAJERO']);
    const vendido = await s.e.llamar(
      'post',
      'contabilidad/paquetes',
      { id_estudiante: s.a, id_paquete: await s.paquete(1, 50), efectivo: '50.00' },
      { usuario: cajero, clave: `${Date.now()}-paquete-${seVa}` },
    );
    const { id } = vendido.body.data;
    const version = async () => (await s.leer(`paquetes/${id}`)).version_fila;
    expect((await s.conta(`paquetes/${id}/observar`, { version_fila: await version(), motivo })).status).toBe(200);
    await s.reloj(seVa ? '2027-03-05T09:00:00' : '2027-03-04T09:00:00');
    if (seVa) await irse(cajero);
    const cuerpo = { version_fila: await version(), efectivo: '40.00', debe: '10.00', motivo };
    expect((await s.conta(`paquetes/${id}/corregir`, cuerpo)).status).toBe(200);
    expect((await s.enCaja(cajero)).efectivo).toBe(enCaja);
  }
});
