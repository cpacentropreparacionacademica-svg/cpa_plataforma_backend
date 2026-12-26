import { LUNES } from '../etapa3/agenda';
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
});
