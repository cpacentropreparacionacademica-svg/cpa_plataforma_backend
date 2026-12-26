import type { Fila } from '../../etapa1/entorno';
import { LUNES } from '../../etapa3/agenda';
import { Cobros, crearCobros } from '../../etapa4/cobros';
import { fijarHoy } from '../comun';
import { CONC, crearCuentaBancaria, csv, movimientosDelBanco, QR, subir } from './comun';

jest.setTimeout(300000);
let s: Cobros;
beforeAll(async () => {
  s = await crearCobros('conciliacion_cobros');
});
afterAll(async () => {
  jest.useRealTimers();
  await s?.e.cerrar();
});

it('empareja lo cobrado por QR: declaraciones, recibos y paquetes', async () => {
  const [a, b, c] = s.alumnos;
  const confirmada = await s.dictar([{ id: a, qr: '105.00', referencia_qr: '7300451' }]);
  expect((await s.confirmar(confirmada)).status).toBe(200);
  const abierta = await s.dictar([{ id: b, qr: '105.00', referencia_qr: '7300988' }], {
    inicio: '17:00',
    fin: '18:30',
  });
  const fiada = await s.dictar([{ id: c, debe: '105.00' }], { inicio: '19:00', fin: '20:30' });
  expect((await s.confirmar(fiada)).status).toBe(200);
  await s.contaOk(`deudas/${c}/cobros`, { efectivo: '50.00', qr: '55.00', referencia_qr: '7311222' });
  await s.vender(a, { efectivo: '0.00', qr: '500.00', referencia_qr: '7322333' });

  fijarHoy('2027-03-05T10:00:00-04:00');
  const cuenta = await crearCuentaBancaria(s.e, s.contador, [QR]);
  const filas = [
    ['7300451', 105],
    ['7300988', 105],
    ['7311222', 55],
    ['7322333', 500],
  ].map(([ref, monto]) => [LUNES, ref, 'ABONO QR', monto]) as never;
  await subir(s.e, cuenta, csv(filas), s.contador);
  const ver = (vista: string) =>
    s.e.ok('get', `${CONC}/cuentas/${cuenta}/propuestas?vista=${vista}`, undefined, { usuario: s.contador });
  const seguras = await ver('SEGURO');
  const probables = await ver('PROBABLE');
  const montos = (l: Fila) => l.filas.map((p: Fila) => p.banco[0].importe).sort();
  expect(montos(seguras)).toEqual(['105.00', '500.00', '55.00']);
  expect(probables.filas).toMatchObject([{ tipo: 'POR_CONFIRMAR', banco: [{ referencia: '7300988' }] }]);

  // Al confirmarla, la misma línea pasa a segura.
  expect((await s.confirmar(abierta)).status).toBe(200);
  const despues = await ver('SEGURO');
  expect(despues.filas).toHaveLength(4);
  const r = await s.e.llamar(
    'post',
    `${CONC}/cuentas/${cuenta}/confirmar-seguros`,
    { huella: despues.huella },
    { usuario: s.contador, clave: 'clave-de-mezcla-uno' },
  );
  expect(r.body.data).toMatchObject({ conciliados: 4 });
  expect(await movimientosDelBanco(s.e, cuenta)).toHaveLength(4);
  // Devolver lo ya conciliado deja su reverso a la vista: el banco sigue teniendo ese dinero.
  await s.contaOk(`declaraciones/${confirmada.id}/devolver`, { motivo: 'No era esa clase' });
  const libro = await ver('SIN_PAREJA_LIBRO');
  expect(libro.filas.map(({ importe, clase }: Fila) => [importe, clase])).toEqual(
    expect.arrayContaining([['-105.00', 'ASIENTO']]),
  );
  const resumen = await s.e.ok('get', `${CONC}/cuentas/${cuenta}/resumen?mes=2027-03`, undefined, {
    usuario: s.contador,
  });
  expect(resumen).toMatchObject({
    saldo_banco: '765.00',
    en_transito: '-105.00',
    sin_registrar: '0.00',
    saldo_libro: '660.00',
  });
  await s.cuadra();
});
