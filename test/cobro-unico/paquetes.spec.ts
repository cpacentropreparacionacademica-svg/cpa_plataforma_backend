import type { Fila } from '../etapa1/entorno';
import { LUNES } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

let s: Ventanilla;
let paquete: string;
beforeEach(async () => {
  s = await abrirVentanilla('cobro_paquetes');
  // Dos horas por Bs 60: la clase de hora y media cuesta Bs 105.
  paquete = await s.paquete(2, 60);
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});

const PAQUETE = () => ({ tipo: 'PAQUETE', id_paquete: paquete });
const clase = (cita: Fila, importe: string) => ({ tipo: 'CLASE', id_cita: cita.id_cita, importe });
const cobrar = (renglones: Fila[], efectivo: string, mas: Fila = {}) =>
  s.cobrar({ id_estudiante: s.a, renglones, efectivo, es_otra: true, ...mas });
const vista = () => s.verCaja(`cobrar/alumnos/${s.a}`);
const cobertura = async () =>
  (await vista()).clases.map(({ cubierta_minutos, cubierta, por_pagar }: Fila) => [
    cubierta_minutos,
    cubierta,
    por_pagar,
  ]);

it('de punta a punta: parte en efectivo y parte por QR, sus horas pagan las clases y lo que falta queda debiendo', async () => {
  const vendido = await cobrar([PAQUETE()], '25.00', { qr: '35.00', referencia_qr: 'QR-PAQ' });
  const { data: cobro } = vendido.body;
  expect(cobro.renglones).toMatchObject([{ tipo: 'PAQUETE', importe: '60.00', minutos: 120, vence: '2027-05-30' }]);
  const enRecibo = { renglones: [{ minutos: 120, vence: '2027-05-30' }] };
  expect(await s.leer(`cobros/${cobro.id}`)).toMatchObject(enRecibo);
  expect((await s.verCaja('cobros')).cobros).toMatchObject([enRecibo]);
  // El paquete lleva a su cobro, también desde la caja de quien lo vendió.
  const { data: mios } = (await s.e.llamar('get', 'caja/paquetes', undefined, { usuario: s.cajero })).body;
  expect(mios).toMatchObject([{ cobro: { id: cobro.id, numero: cobro.numero } }]);
  expect((await s.verCaja(`paquetes/${mios[0].id}`)).cobro).toEqual({ id: cobro.id, numero: cobro.numero });
  expect((await s.leer(`paquetes/${mios[0].id}`)).cobro).toEqual({ id: cobro.id, numero: cobro.numero });
  const horas = { minutos_totales: 120, minutos_usados: 0, minutos_reservados: 0, minutos_libres: 120 };
  expect((await vista()).paquetes_vigentes).toEqual([
    {
      id: mios[0].id,
      nombre: 'Diez horas',
      ...horas,
      vence: '2027-05-30',
      estado: 'POR_CONFIRMAR',
      por_revisar: true,
      previsto: null,
    },
  ]);

  expect((await s.revisar(cobro.id)).status).toBe(200);
  // Es un derecho a horas: ni saldo a favor ni ingreso todavía.
  const saldos = async () => ({
    paquete: await s.saldo(`2.1.06.E${s.a}`),
    ingreso: await s.saldo('4.1.01.001'),
  });
  expect(await saldos()).toEqual({ paquete: '60.00', ingreso: '0.00' });
  const aFavor = await s.e.sql(`SELECT 1 FROM contabilidad.v_movimiento_contable WHERE codigo_cuenta LIKE '2.1.07%'`);
  expect(aFavor).toEqual([]);
  expect(await vista()).toMatchObject({
    saldo_a_favor: { total: '0.00', reservado: '0.00', disponible: '0.00' },
    paquetes_vigentes: [{ estado: 'VIGENTE', por_revisar: false }],
  });
  const comoDinero = await cobrar([{ tipo: 'PRODUCTO', id_bien: await s.producto(), cantidad: '1' }], '0.00', {
    saldo_a_favor: '12.00',
  });
  expect(error(comoDinero)[1]).toBe('SALDO_A_FAVOR_INSUFICIENTE');
  expect(
    error(await s.conta(`deudas/${s.a}/devoluciones`, { importe: '10.00', motivo: 'Lo quiere en dinero' }))[1],
  ).toBe('SALDO_A_FAVOR_INSUFICIENTE');

  // Hora y media: el ingreso nace al usar las horas, por lo que costaron.
  const primera = await s.dictar([{ id: s.a, minutos_paquete: 90 }], HORAS[0]);
  expect((await vista()).paquetes_vigentes).toMatchObject([{ minutos_reservados: 90, minutos_libres: 30 }]);
  expect((await s.confirmar(primera)).status).toBe(200);
  expect(await saldos()).toEqual({ paquete: '15.00', ingreso: '45.00' });
  expect((await vista()).paquetes_vigentes).toMatchObject([{ minutos_usados: 90, minutos_reservados: 0 }]);

  // La segunda agota la media hora que queda; la otra hora queda como deuda.
  const cita = await s.crear({ fecha: LUNES, hora_inicio: '17:00', hora_fin: '18:30' });
  expect(await cobertura()).toEqual([[30, 'PARTE', '70.00']]);
  await s.e.ok(
    'post',
    `agenda/citas/${cita.id_cita}/cancelar`,
    { version: 1, motivo: 'AVISO_ALUMNO' },
    {
      usuario: s.coordinacion,
      clave: 'cancelar-para-dictar',
    },
  );
  const segunda = await s.dictar([{ id: s.a, minutos_paquete: 30, debe: '70.00' }], HORAS[1]);
  expect((await s.confirmar(segunda)).status).toBe(200);
  expect(await saldos()).toEqual({ paquete: '0.00', ingreso: '130.00' });
  expect(await vista()).toMatchObject({ debe: '70.00', paquetes_vigentes: [], pendientes: [{ saldo: '70.00' }] });
});

it('una clase que cubren sus horas no se cobra otra vez, tampoco con el paquete en el mismo cobro', async () => {
  const citas = [];
  for (const fecha of ['2027-03-02', '2027-03-03', '2027-03-04']) citas.push(await s.crear({ fecha }));
  const [una, dos, tres] = citas;
  expect(await cobertura()).toEqual([
    [0, 'NO', '105.00'],
    [0, 'NO', '105.00'],
    [0, 'NO', '105.00'],
  ]);
  const juntos = await cobrar([clase(una, '105.00'), PAQUETE()], '165.00');
  expect(error(juntos)).toEqual([409, 'CUBIERTA_POR_PAQUETE']);
  expect(juntos.body.error).toMatchObject({ field: 'id_cita', index: 0 });
  expect(error(await s.previa({ id_estudiante: s.a, renglones: [PAQUETE(), clase(una, '1.00')] }))[1]).toBe(
    'CUBIERTA_POR_PAQUETE',
  );
  // La segunda, solo lo que las horas no alcanzan.
  const deMas = await cobrar([PAQUETE(), clase(dos, '70.01')], '130.01');
  expect(deMas.body.error).toMatchObject({ code: 'PAGO_MAYOR_A_LA_CLASE', faltan: '70.00', index: 1 });
  expect((await cobrar([PAQUETE(), clase(dos, '70.00')], '130.00')).status).toBe(201);
  expect(await cobertura()).toEqual([
    [90, 'TODA', '0.00'],
    [30, 'TODA', '0.00'],
    [0, 'NO', '105.00'],
  ]);
  expect(error(await cobrar([clase(una, '1.00')], '1.00'))).toEqual([409, 'CUBIERTA_POR_PAQUETE']);
  // La tercera ya pagada no gasta horas del paquete siguiente.
  expect((await cobrar([clase(tres, '105.00')], '105.00')).status).toBe(201);
  expect((await cobrar([PAQUETE()], '60.00')).status).toBe(201);
  await s.crear({ fecha: '2027-03-05' });
  expect((await cobertura()).slice(2)).toEqual([
    [0, 'NO', '0.00'],
    [90, 'TODA', '0.00'],
  ]);
});

it('reparte como al cerrar la clase: por fecha, el que vence antes, solo si vale ese día', async () => {
  const corto = await s.paquete(1, 30);
  await s.e.sql(`UPDATE servicios_educativos.paquetes_producto_educativo SET vigencia_dias = 2 WHERE id_paquete = $1`, [
    corto,
  ]);
  expect((await cobrar([PAQUETE(), { tipo: 'PAQUETE', id_paquete: corto }], '90.00')).status).toBe(201);
  // Se agendan en desorden: manda la fecha.
  for (const fecha of ['2027-06-08', '2027-03-08', '2027-03-02', '2027-03-04']) await s.crear({ fecha });
  expect(await cobertura()).toEqual([
    // El corto (60) y 30 del largo; después solo queda el largo, y en junio ya venció.
    [90, 'TODA', '0.00'],
    [90, 'TODA', '0.00'],
    [0, 'NO', '105.00'],
    [0, 'NO', '105.00'],
  ]);
  // Y eso es lo que toma de verdad al cerrarla.
  await s.dictar([{ id: s.a, minutos_paquete: 90 }], { ...HORAS[4], fecha: '2027-03-03' });
  const tomados = `SELECT minutos, reservados FROM contabilidad.paquete_alumno ORDER BY minutos`;
  expect(await s.e.sql(tomados)).toEqual([
    { minutos: 60, reservados: 60 },
    { minutos: 120, reservados: 30 },
  ]);
});

it('mira todas sus clases, no solo las treinta que se muestran', async () => {
  const grande = await s.paquete(47, 900);
  const dias = Array.from({ length: 40 }, (_, i) =>
    new Date(Date.UTC(2027, 2, 2 + i)).toISOString().slice(0, 10),
  ).filter((dia) => new Date(`${dia}T00:00:00Z`).getUTCDay());
  const citas = [];
  for (const fecha of dias.slice(0, 32)) citas.push(await s.crear({ fecha }));
  expect((await cobrar([{ tipo: 'PAQUETE', id_paquete: grande }], '900.00')).status).toBe(201);
  expect((await vista()).clases).toHaveLength(30);
  expect(error(await cobrar([clase(citas[30], '1.00')], '1.00'))[1]).toBe('CUBIERTA_POR_PAQUETE');
  expect((await cobrar([clase(citas[31], '70.00')], '70.00')).status).toBe(201);
});

it('corregir: la clase ya pagada se queda; con un paquete nuevo en el cobro, no', async () => {
  const cita = await s.crear({ fecha: '2027-03-02' });
  const { data: cobro } = (await cobrar([clase(cita, '105.00')], '105.00')).body;
  expect((await cobrar([PAQUETE()], '60.00')).status).toBe(201);
  const corregir = async (renglones: Fila[], pago: Fila) => {
    const { version_fila } = await s.verCaja(`cobros/${cobro.id}`);
    return s.caja(`cobros/${cobro.id}/corregir`, { id_estudiante: s.a, renglones, version_fila, ...pago });
  };
  const porQr = await corregir([clase(cita, '105.00')], { efectivo: '0.00', qr: '105.00', referencia_qr: 'QR-C' });
  expect(porQr.status).toBe(200);
  expect(error(await corregir([clase(cita, '105.00'), PAQUETE()], { efectivo: '165.00' }))).toEqual([
    409,
    'CUBIERTA_POR_PAQUETE',
  ]);
});

it('vender el paquete y cobrar la clase a la vez: nunca las dos cosas por la misma clase', async () => {
  for (const fecha of ['2027-03-02', '2027-03-03', '2027-03-04', '2027-03-05']) {
    const cita = await s.crear({ fecha, hora_inicio: '15:00', hora_fin: '17:00' });
    const chico = await s.paquete(2, 40);
    const [vendido, pagada] = await Promise.all([
      cobrar([{ tipo: 'PAQUETE', id_paquete: chico }], '40.00'),
      s.cobrar({ id_estudiante: s.a, renglones: [clase(cita, '140.00')], efectivo: '140.00' }, s.cajero2),
    ]);
    expect(vendido.status).toBe(201);
    const { clases, paquetes_vigentes } = await vista();
    const { cubierta, pagado } = clases.find(({ id_cita }: Fila) => id_cita === cita.id_cita);
    // Si la clase se pagó primero, las horas quedan libres para otra.
    expect([pagada.status, cubierta, pagado]).toEqual(
      pagada.status === 201 ? [201, 'NO', '140.00'] : [409, 'TODA', '0.00'],
    );
    expect(paquetes_vigentes.length).toBeGreaterThan(0);
  }
});

it('un paquete vendido aparte no tiene cobro', async () => {
  const venta = { id_estudiante: s.a, id_paquete: paquete, efectivo: '60.00' };
  expect((await s.conta('paquetes', venta, s.cajero)).status).toBe(201);
  const { data } = (await s.e.llamar('get', 'caja/paquetes', undefined, { usuario: s.cajero })).body;
  expect(data).toMatchObject([{ cobro: null }]);
});
