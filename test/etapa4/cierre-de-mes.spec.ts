import { clave, LUNES } from '../etapa3/agenda';
import { Cobros, crearCobros, error } from './cobros';

jest.setTimeout(240000);

let s: Cobros;
let ruta: string;
beforeEach(async () => {
  s = await crearCobros('cierre_mes');
  const { data } = await s.e.ok(
    'post',
    'contabilidad/reportes/periodos',
    { anio: 2027, mes: 3 },
    { usuario: s.contador },
  );
  ruta = `contabilidad/reportes/periodos/${data?.id_periodo ?? (await idPeriodo())}/cerrar`;
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});
const idPeriodo = async () =>
  (await s.e.sql(`SELECT id_periodo FROM contabilidad.periodo_contable WHERE codigo = '2027-03'`))[0].id_periodo;
const cerrar = (cuerpo = {}) => s.e.llamar('post', ruta, cuerpo, { usuario: s.contador });
const estado = async () =>
  (
    await s.e.sql(
      `SELECT estado, pendientes_al_cerrar AS n, motivo_pendientes AS motivo FROM contabilidad.periodo_contable WHERE codigo = '2027-03'`,
    )
  )[0];

describe('Cerrar el mes con cobros sin revisar', () => {
  it('por confirmar: exige un motivo, lo guarda y después se asienta con otra fecha', async () => {
    const pendiente = await s.dictar([{ id: s.alumnos[0], efectivo: '105.00' }]);
    const rechazo = await cerrar();
    expect(error(rechazo)).toEqual([409, 'DECLARACIONES_PENDIENTES']);
    expect(rechazo.body.error).toMatchObject({ por_confirmar: 1, observadas: 0, field: 'motivo_pendientes' });
    expect((await cerrar({ motivo_pendientes: 'no' })).status).toBe(400);
    // Ni saltándose la API.
    await expect(
      s.e.sql(`UPDATE contabilidad.periodo_contable SET estado = 'CERRADO' WHERE codigo = '2027-03'`),
    ).rejects.toThrow(/por confirmar/);
    expect(await estado()).toEqual({ estado: 'ABIERTO', n: null, motivo: null });

    expect((await cerrar({ motivo_pendientes: 'El tutor entrega el lunes' })).status).toBeLessThan(300);
    expect(await estado()).toEqual({ estado: 'CERRADO', n: 1, motivo: 'El tutor entrega el lunes' });

    // Ya no se puede observar: el tutor no podría corregirla.
    const { version_fila } = pendiente;
    const observar = await s.conta(`declaraciones/${pendiente.id}/observar`, { version_fila, motivo: 'Falta dinero' });
    expect(error(observar)).toEqual([409, 'PERIODO_CERRADO']);
    expect(error(await s.confirmar(pendiente))).toEqual([409, 'PERIODO_CERRADO']);
    await s.reloj('2027-04-02T09:00:00');
    expect((await s.confirmar(pendiente, { fecha_contable: '2027-04-02' })).status).toBe(200);
  });

  it('observada: no se cierra ni con motivo', async () => {
    const { id, version_fila } = await s.dictar([{ id: s.alumnos[0], efectivo: '105.00' }]);
    await s.contaOk(`declaraciones/${id}/observar`, { version_fila, motivo: 'Falta dinero' });
    const rechazo = await cerrar({ motivo_pendientes: 'Lo vemos después' });
    expect(error(rechazo)).toEqual([409, 'DECLARACIONES_PENDIENTES']);
    expect(rechazo.body.error).toMatchObject({ observadas: 1 });
    expect((await estado()).estado).toBe('ABIERTO');
  });

  it('todo revisado: se cierra sin motivo, aunque se envíe uno', async () => {
    await s.confirmar(await s.dictar([{ id: s.alumnos[0], efectivo: '105.00' }], { fecha: LUNES }));
    expect((await cerrar({ motivo_pendientes: 'Sobra' })).status).toBeLessThan(300);
    expect(await estado()).toEqual({ estado: 'CERRADO', n: null, motivo: null });
  });

  it('la del día 1 que empezó el último del mes anterior se declara, se asienta y se paga en ese mes', async () => {
    const [a] = s.alumnos;
    await s.e.sql(`UPDATE servicios_educativos.agenda_regla SET hora_apertura = '00:00', hora_cierre = '23:59'`);
    await s.reloj('2027-03-31T20:00:00');
    const cita = await s.crear({ fecha: '2027-04-01', hora_inicio: '00:00', hora_fin: '01:00' });
    const como = { usuario: s.ana };
    await s.reloj('2027-03-31T23:50:00');
    await s.e.ok('post', `tutor/citas/${cita.id_cita}/iniciar`, { version: 1 }, { ...como, clave: clave() });
    await s.reloj('2027-04-01T00:50:00');
    const alumnos = [{ id: a, falta: false, total_acordado: '60', motivo_rebaja: 'PROMOCION', efectivo: '60.00' }];
    await s.e.ok('post', `tutor/citas/${cita.id_cita}/cerrar`, { version: 2, alumnos }, { ...como, clave: clave() });

    const declarada = await s.declaracion(cita.id_cita);
    expect(declarada).toMatchObject({ fecha: '2027-03-31', asiento_propuesto: { fecha: '2027-03-31' } });
    expect((await cerrar()).body.error).toMatchObject({ code: 'DECLARACIONES_PENDIENTES', por_confirmar: 1 });
    expect((await s.confirmar(declarada)).body.data).toMatchObject({ fecha_contable: '2027-03-31' });
    const previa = (desde: string, hasta: string) =>
      s.contaOk('liquidaciones/previa', { id_tutor: s.tutorAna, desde, hasta });
    // Una hora entera, una sola vez: en marzo y no en abril.
    expect((await previa('2027-03-01', '2027-03-31')).clases).toMatchObject([
      { fecha: '2027-03-31', segundos: 3600, importe: '45.00' },
    ]);
    expect((await previa('2027-04-01', '2027-04-01')).clases).toEqual([]);
    expect((await s.leer('rebajas?desde=2027-03-31&hasta=2027-03-31')).totales).toMatchObject({ rebajado: '10.00' });
    expect((await cerrar()).status).toBeLessThan(300);
  });
});
