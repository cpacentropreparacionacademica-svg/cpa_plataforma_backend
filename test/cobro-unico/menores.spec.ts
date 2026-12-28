import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

let s: Ventanilla;
beforeAll(async () => {
  s = await abrirVentanilla('cobro_menores');
});
afterAll(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});

const motivo = 'No va a pagar';
const anticipo = (importe: string, id_estudiante = s.a) => ({
  ...{ id_estudiante, renglones: [{ tipo: 'ANTICIPO', importe }], efectivo: importe },
});

it('un precio de cero escrito se rechaza, y no se cobra el del catálogo sin decirlo', async () => {
  const uno = (precio?: string) => ({
    ...{ renglones: [{ tipo: 'PRODUCTO', id_bien: producto, cantidad: '1', precio }], efectivo: '12.00' },
  });
  const producto = await s.producto(5);
  for (const pide of [await s.previa(uno('0.00')), await s.cobrar(uno('0'))]) {
    expect(error(pide)).toEqual([422, 'REGLA_NO_CUMPLIDA']);
    expect(pide.body.error).toMatchObject({ field: 'precio', index: 0 });
  }
  expect((await s.cobrar(uno())).status).toBe(201);
});

it('en caja se cobra con la fecha de hoy; con otra, solo contabilidad', async () => {
  const otro = { ...anticipo('7.00', s.b), fecha: '2027-02-28' };
  expect(error(await s.previa(otro))).toEqual([422, 'FECHA_INVALIDA']);
  expect(error(await s.cobrar(otro))).toEqual([422, 'FECHA_INVALIDA']);
  expect((await s.cobrar({ ...otro, fecha: '2027-03-01' })).status).toBe(201);
  expect((await s.cobrar(otro, s.contador)).body.data).toMatchObject({ fecha: '2027-02-28' });
});

it('no se castiga a quien tiene dinero a su favor, ni a quien lo dejó y espera el check', async () => {
  const { id_partida } = await s.deber(s.a, HORAS[0]);
  const partidas = [{ id_partida, importe: '105.00' }];
  const proponer = () => s.conta('castigos', { id_estudiante: s.a, partidas, motivo });
  const propuesto = (await proponer()).body.data;
  const cobro = await s.cobrarOk(anticipo('40.00'));
  const espera = await proponer();
  expect(error(await s.conta(`castigos/${propuesto.id}/aprobar`, {}, s.direccion))).toEqual([
    409,
    'TIENE_SALDO_A_FAVOR',
  ]);
  expect((await s.conta(`castigos/${propuesto.id}/rechazar`, {}, s.direccion)).status).toBe(200);
  const usar = () =>
    s.cobrar({
      id_estudiante: s.a,
      renglones: [{ tipo: 'DEUDA', id_partida, importe: '40.00' }],
      saldo_a_favor: '40.00',
    });
  // Ese dinero existe: se dice por qué todavía no se puede usar.
  const todavia = await usar();
  expect(error(todavia)).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
  expect(todavia.body.error).toMatchObject({ a_favor: '0.00', por_revisar: '40.00' });
  expect(todavia.body.message).toContain('esperan el check');
  expect((await s.revisar(cobro.id)).status).toBe(200);
  const conSaldo = await proponer();
  expect(error(conSaldo)).toEqual([409, 'TIENE_SALDO_A_FAVOR']);
  expect(conSaldo.body.error).toMatchObject({ a_favor: '40.00', por_revisar: '0.00' });
  expect(espera.status).toBe(409);
  const pago = (await usar()).body.data;
  expect((await s.revisar(pago.id)).status).toBe(200);
  partidas[0].importe = '65.00';
  expect((await proponer()).status).toBe(201);
});

it('con una rebaja sin autorizar, Cobrar pide lo mismo que ve el tutor', async () => {
  const [inicio, fin] = ['15:00', '16:30'];
  const { id_cita } = await s.crear({ alumnos: [s.b], fecha: '2027-03-02', hora_inicio: inicio, hora_fin: fin });
  const acuerdo = { id_estudiante: s.b, total_acordado: '20.00', motivo_rebaja: 'OTRO', detalle_rebaja: 'Hermanos' };
  const cambios: Fila = { version: 1, alcance: 'ESTA', cambios: { acuerdos: [acuerdo] } };
  await s.e.ok('patch', `agenda/citas/${id_cita}`, cambios, { usuario: s.coordinacion, clave: clave() });
  const { alumnos } = await s.e.ok('get', `tutor/citas/${id_cita}`, undefined, { usuario: s.ana });
  const { clases } = await s.verCaja(`cobrar/alumnos/${s.b}`);
  const clase = clases.find((una: Fila) => una.id_cita === id_cita);
  expect(alumnos[0].total_acordado).toBe('20.00');
  expect(clase).toMatchObject({
    precio: '20.00',
    por_pagar: '20.00',
    rebaja_por_autorizar: alumnos[0].descuento.por_autorizar,
  });
  const paga = (importe: string) =>
    s.cobrar({ id_estudiante: s.b, renglones: [{ tipo: 'CLASE', id_cita, importe }], efectivo: importe });
  expect(error(await paga('20.01'))).toEqual([422, 'PAGO_MAYOR_A_LA_CLASE']);
  expect((await paga('20.00')).status).toBe(201);
});

it('se encuentra al alumno en el orden en que se diga su nombre', async () => {
  const datos = `nombres = 'Juan Carlos', apellidos = 'Pérez Ríos'`;
  await s.e.sql(`UPDATE persona.persona SET ${datos} WHERE id_persona = $1`, [s.a]);
  const buscar = async (texto: string) =>
    ((await s.verCaja(`cobrar/alumnos?buscar=${encodeURIComponent(texto)}`)) as unknown as Fila[]).map(({ id }) => id);
  for (const texto of ['perez juan', 'Juan Pérez', 'rios,  juan', 'juan carlos perez rios', 'pere']) {
    expect([texto, await buscar(texto)]).toEqual([texto, [s.a]]);
  }
  expect(await buscar('perez maria')).toEqual([]);
});
