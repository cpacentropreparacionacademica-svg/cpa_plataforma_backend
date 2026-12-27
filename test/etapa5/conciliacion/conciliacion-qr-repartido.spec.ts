import type { Fila } from '../../etapa1/entorno';
import { LUNES } from '../../etapa3/agenda';
import { Cobros, crearCobros, error } from '../../etapa4/cobros';
import { fijarHoy } from '../comun';
import { CONC, crearCuentaBancaria, csv, QR, subir } from './comun';

jest.setTimeout(300000);
let s: Cobros;
beforeAll(async () => {
  s = await crearCobros('conciliacion_repartido');
});
afterAll(async () => {
  jest.useRealTimers();
  await s?.e.cerrar();
});

it('un solo depósito de QR se empareja con todas sus partes, y solo cuando están todas confirmadas', async () => {
  const [a, b, c] = s.alumnos;
  // Un QR de 260: dos clases de dos hermanos (105 y 105) y un cobro de deuda (50).
  const una = await s.dictar([{ id: a, qr: '105.00', referencia_qr: 'HNOS-700145', qr_total: '260.00' }]);
  const dos = await s.dictar([{ id: b, qr: '105.00', referencia_qr: 'hnos 700145' }], {
    inicio: '17:00',
    fin: '18:30',
  });
  const fiada = await s.dictar([{ id: c, debe: '105.00' }], { inicio: '19:00', fin: '20:30' });
  expect((await s.confirmar(fiada)).status).toBe(200);
  await s.contaOk(`deudas/${c}/cobros`, { efectivo: '0.00', qr: '50.00', referencia_qr: 'HNOS-700145' });
  expect((await s.confirmar(una)).status).toBe(200);

  fijarHoy('2027-03-05T10:00:00-04:00');
  const cuenta = await crearCuentaBancaria(s.e, s.contador, [QR]);
  // Otro depósito del mismo monto que una parte: no debe robarle la pareja.
  await subir(s.e, cuenta, csv([[LUNES, 'HNOS700145', 'ABONO QR', 260], [LUNES, '999001', 'ABONO QR', 105]] as never), s.contador); // prettier-ignore
  const ver = (vista: string) =>
    s.e.ok('get', `${CONC}/cuentas/${cuenta}/propuestas?vista=${vista}`, undefined, { usuario: s.contador });
  const antes = await ver('SEGURO');
  expect(antes.filas).toEqual([]);
  const probables = await ver('PROBABLE');
  const deTodo = probables.filas.find((p: Fila) => p.banco[0].importe === '260.00');
  expect([deTodo?.tipo, deTodo?.libro.length]).toEqual(['POR_CONFIRMAR', 3]);

  expect((await s.confirmar(dos)).status).toBe(200);
  const despues = await ver('SEGURO');
  expect(despues.filas.map((p: Fila) => [p.banco[0].importe, p.libro.map((l: Fila) => l.importe).sort()])).toEqual([
    ['260.00', ['105.00', '105.00', '50.00']],
  ]);
  const r = await s.e.llamar(
    'post',
    `${CONC}/cuentas/${cuenta}/confirmar-seguros`,
    { huella: despues.huella },
    { usuario: s.contador, clave: 'clave-de-repartido-uno' },
  );
  expect(r.body.data).toMatchObject({ conciliados: 1 });
  expect((await ver('SIN_PAREJA_LIBRO')).filas).toEqual([]);
  expect(
    await s.e.ok('get', `${CONC}/cuentas/${cuenta}/resumen?mes=2027-03`, undefined, { usuario: s.contador }),
  ).toMatchObject({ saldo_banco: '365.00', saldo_libro: '260.00', sin_registrar: '105.00', en_transito: '0.00' });
  await s.cuadra();
});

it('una declaración devuelta a la bandeja no se avisa como QR que no llegó', async () => {
  const [a] = s.alumnos;
  const horas = { fecha: '2027-03-03', inicio: '09:00', fin: '10:30' };
  const clase = await s.dictar([{ id: a, qr: '105.00', referencia_qr: '8800123' }], horas);
  const { id: cuenta } = (await s.e.ok('get', `${CONC}/cuentas`, undefined, { usuario: s.contador }))[0];
  const avisos = async () =>
    (await s.e.ok('get', `${CONC}/cuentas/${cuenta}/avisos`, undefined, { usuario: s.contador })).filter(
      ({ tipo, libro }: Fila) => tipo === 'QR_SIN_LLEGAR' && libro[0].numero === clase.numero,
    ).length;
  // Se confirmó antes de tener el extracto de ese día: con él, ya no se podría.
  expect((await s.confirmar(clase)).status).toBe(200);
  fijarHoy('2027-03-11T10:00:00-04:00');
  await subir(s.e, cuenta, csv([['2027-03-03', '999002', 'X', 1]] as never, 365), s.contador, { hasta: '2027-03-10' });
  expect(await avisos()).toBe(1);
  await s.contaOk(`declaraciones/${clase.id}/devolver`, { motivo: 'El dinero nunca llegó' });
  expect(await avisos()).toBe(0);
  expect(error(await s.confirmar(await s.leer(`declaraciones/${clase.id}`)))).toEqual([409, 'QR_NO_ESTA_EN_EL_BANCO']);
});
