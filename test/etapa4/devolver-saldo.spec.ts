import { readFileSync } from 'fs';
import path from 'path';
import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave } from '../etapa3/agenda';
import { Cobros, crearCobros, error } from './cobros';

jest.setTimeout(240000);

let s: Cobros;
let a: string;
beforeEach(async () => {
  s = await crearCobros('devolver_saldo');
  [a] = s.alumnos;
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});
const cuenta = () => s.leer(`deudas/${a}`);
const devolver = (importe: string, usuario = s.contador, llave = clave()) =>
  s.e.llamar(
    'post',
    `contabilidad/deudas/${a}/devoluciones`,
    { importe, motivo: 'Lo pidió su familia', es_otra: true, fuera_de_caja: 'Lo entregó dirección' },
    { usuario, clave: llave },
  );
const pagarDeMas = async (cuanto: number, opciones = {}) => {
  const pago = { id: a, efectivo: (105 + cuanto).toFixed(2), queda_a_favor: cuanto.toFixed(2) };
  const declarada = await s.dictar([pago], opciones);
  expect((await s.confirmar(declarada)).status).toBe(200);
  return declarada;
};

describe('Devolver en efectivo', () => {
  it('sale de caja y baja el pasivo; no pasa de lo disponible y anular lo repone', async () => {
    await pagarDeMas(20);
    const caja = async () =>
      Number(
        (
          await s.e.sql(
            `SELECT SUM(m.debe - m.haber) AS saldo FROM contabilidad.transaccion_movimiento_cuenta m
              WHERE m.id_cuenta IN (SELECT id_cuenta FROM contabilidad.configuracion_cuenta_operativa WHERE codigo = 'CANAL_COBRO_EFECTIVO')`,
          )
        )[0].saldo,
      );
    const antes = await caja();
    expect(error(await devolver('20.01'))).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
    expect((await devolver('0')).status).toBe(400);
    const devolucion = (await devolver('12.00')).body.data;
    expect(devolucion).toMatchObject({
      ...{ numero: expect.stringMatching(/^DV-2027-\d{4}$/), importe: '12.00', anulada: false, alumno: { id: a } },
      numero_asiento: expect.any(String),
    });
    expect([antes - (await caja()), await s.saldo(`2.1.07.E${a}`)]).toEqual([12, '8.00']);
    expect(await s.saldo('4.1.01.001')).toBe('105.00');
    expect((await cuenta()).saldo_a_favor_origen).toMatchObject([{ usado: '12.00', queda: '8.00' }]);
    expect((await cuenta()).movimientos.at(-1)).toMatchObject({ documento: devolucion.numero });
    const anulada = await s.contaOk(`devoluciones/${devolucion.id}/anular`, { motivo: 'No se entregó' });
    expect(anulada.anulada).toBe(true);
    expect([antes - (await caja()), await s.saldo(`2.1.07.E${a}`)]).toEqual([0, '20.00']);
    expect((await s.conta(`devoluciones/${devolucion.id}/anular`, { motivo: 'Otra vez' })).status).toBe(409);
  });

  it('lo apartado para una clase no se devuelve, y el saldo de un asiento manual también sirve', async () => {
    await pagarDeMas(20);
    await s.darSaldo(a, 10);
    expect((await cuenta()).saldo_a_favor.disponible).toBe('30.00');
    const apartada = await s.dictar([{ id: a, efectivo: '80.00', saldo_a_favor: '25.00' }], {
      ...{ inicio: '17:00', fin: '18:30' },
    });
    expect(error(await devolver('5.01'))).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
    const codigos = apartada.asiento_propuesto.lineas.map(({ cuenta: una, debe }: Fila) => [una.codigo, debe]);
    expect(codigos).toEqual(
      expect.arrayContaining([
        [`1.1.02.01.E${a}`, '10.00'],
        [`2.1.07.E${a}`, '15.00'],
      ]),
    );
    expect((await s.confirmar(apartada)).status).toBe(200);
    expect((await devolver('5.00')).status).toBe(201);
    expect((await cuenta()).saldo_a_favor.total).toBe('0.00');
  });

  it('un asiento manual tampoco saca más de lo que hay', async () => {
    await pagarDeMas(20);
    const [{ id_cuenta }] = await s.e.sql(`SELECT id_cuenta FROM contabilidad.cuenta WHERE codigo = $1`, [
      `2.1.07.E${a}`,
    ]);
    const [{ caja }] = await s.e.sql(
      `SELECT id_cuenta AS caja FROM contabilidad.configuracion_cuenta_operativa WHERE codigo = 'CANAL_COBRO_EFECTIVO'`,
    );
    const manual = (importe: number) =>
      s.conta('transaccion/con-movimientos', {
        transaccion: { tipo_transaccion: 'GENERAL', fecha_transaccion: '2027-03-01', glosa: 'Ajuste' },
        movimientos: [
          { id_cuenta: Number(id_cuenta), debe: importe, haber: 0 },
          { id_cuenta: Number(caja), debe: 0, haber: importe },
        ],
      });
    expect(error(await manual(20.01))).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
    expect((await manual(20)).status).toBe(201);
    expect((await cuenta()).saldo_a_favor.total).toBe('0.00');
  });

  it('dos a la vez, o la misma dos veces, entregan el dinero una sola vez', async () => {
    await pagarDeMas(20);
    const misma = clave();
    const respuestas = await Promise.all([
      ...[devolver('20.00', s.contador, misma), devolver('20.00', s.contador, misma), devolver('20.00', s.contador2)],
    ]);
    const hechas = new Set(respuestas.filter(({ status }) => status === 201).map(({ body }) => body.data.id));
    expect(hechas.size).toBe(1);
    const filas = await s.e.sql(`SELECT SUM(importe)::text AS total FROM contabilidad.devolucion_saldo`);
    expect(filas).toEqual([{ total: '20.00' }]);
  });

  it('solo quien puede anular un cobro, y nadie a sí mismo', async () => {
    await pagarDeMas(20);
    for (const usuario of [s.administracion, s.ana, await crearUsuario(s.e, ['CAJERO'])]) {
      expect((await devolver('5.00', usuario)).status).toBe(403);
    }
    const propio = await devolver('5.00', Number(a));
    expect(propio.status).toBe(403);
    await devolver('5.00');
    await expect(s.e.sql(`UPDATE contabilidad.devolucion_saldo SET importe = 1`)).rejects.toThrow();
    const sinClave = await s.e.llamar(
      ...(['post', `contabilidad/deudas/${a}/devoluciones`, { importe: '5.00', motivo: 'Sin clave' }] as const),
      { usuario: s.contador },
    );
    expect(sinClave.status).toBe(400);
  });
});

describe('Lista de control de la gestión', () => {
  it('la consulta escrita en la documentación cuenta lo que espera al contador', async () => {
    const texto = readFileSync(path.resolve(__dirname, '../../src/modules/cobros/README.md'), 'utf8');
    const consulta = /<!-- control -->\s*```sql\n([\s\S]+?)```/.exec(texto)?.[1] ?? '';
    const contar = async (desde = '2027-01-01', hasta = '2027-12-31') => (await s.e.sql(consulta, [desde, hasta]))[0];
    expect(await contar()).toEqual({ cantidad: 0, importe: '0.00', ejemplos: null });
    const declarada = await s.dictar([{ id: a, efectivo: '125.00', queda_a_favor: '20.00' }]);
    const paquete = await s.soloVender(a);
    const otro = await s.soloVender(a);
    await s.contaOk(`paquetes/${otro.id}/observar`, { version_fila: otro.version_fila, motivo: 'Revisar' });
    expect(await contar()).toMatchObject({ cantidad: 3, importe: '1125.00' });
    expect((await contar()).ejemplos).toContain(declarada.numero);
    expect(await contar('2026-01-01', '2026-12-31')).toMatchObject({ cantidad: 0 });
    await s.confirmar(declarada);
    await s.confirmarPaquete(paquete);
    expect(await contar()).toMatchObject({ cantidad: 1, ejemplos: [otro.numero] });
  });
});
