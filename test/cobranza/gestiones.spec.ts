import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave, LUNES } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { abrirVentanilla, Ventanilla } from '../cobro-unico/ventanilla';
import { deudaAnterior, OTRO } from './cobranza';

jest.setTimeout(240000);

let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('cobranza_gestiones');
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});

const LLAMADA = { medio: 'LLAMADA', resultado: 'NO_CONTESTA' };
const PROMESA = { medio: 'WHATSAPP', resultado: 'PROMETIO', promesa_fecha: '2027-03-03', promesa_importe: '100.00' };
const anotar = (cuerpo: Fila, usuario = s.contador, id = s.a) => s.conta(`deudas/${id}/gestiones`, cuerpo, usuario);
const ver = async (id = s.a) => (await s.leer('deudas')).alumnos.find((una: Fila) => una.id === id) as Fila;
const estado = async () => {
  const { promesa, llamar } = await ver();
  return [promesa?.estado, promesa?.pagado, llamar];
};
const a = (dia: string) => s.reloj(`${dia}T09:00:00`);
const pagar = (id_partida: string, importe: string, rebaja?: Fila) =>
  s.cobrarOk({
    ...{ id_estudiante: s.a, renglones: [{ tipo: 'DEUDA', id_partida, importe, rebaja }], efectivo: importe },
    es_otra: true,
  });

it('la promesa se cumple solo con pagos de su deuda posteriores, con check o sin él, y se deshace si se anulan', async () => {
  const { id_partida } = await deudaAnterior(s, s.a, '300.00', '2026-12-01');
  expect((await ver()).llamar).toBe(true);
  await pagar(id_partida, '50.00');
  const { status, body } = await anotar({ ...PROMESA, nota: '  Paga la mamá ' });
  expect(status).toBe(201);
  expect(body.data).toMatchObject({
    ...{
      fecha: LUNES,
      medio: 'WHATSAPP',
      resultado: 'PROMETIO',
      promesa_fecha: '2027-03-03',
      promesa_importe: '100.00',
    },
    ...{ volver_el: null, nota: 'Paga la mamá', quien: expect.any(String) },
  });
  // Lo pagado antes no cuenta, y a quien ya se llamó hoy no le toca.
  expect(await estado()).toEqual(['VIGENTE', '0.00', false]);
  // Un anticipo o una compra no pagan lo que debía; una rebaja tampoco.
  const cien = (renglon: Fila) => ({
    id_estudiante: s.a,
    renglones: [{ ...renglon, importe: '100.00' }],
    efectivo: '100.00',
  });
  await s.cobrarOk(cien({ tipo: 'ANTICIPO' }));
  await s.cobrarOk({ ...cien(OTRO), es_otra: true }, s.contador2);
  const parcial = await pagar(id_partida, '60.00', { importe: '40.00', motivo: 'Hermanos' });
  expect(await estado()).toEqual(['VIGENTE', '60.00', false]);
  await a('2027-03-02');
  expect(await estado()).toEqual(['VIGENTE', '60.00', false]);
  await a('2027-03-03');
  expect(await estado()).toEqual(['VIGENTE', '60.00', false]);
  await s.reloj('2027-03-03T16:00:00');
  expect(await estado()).toEqual(['VIGENTE', '60.00', true]);
  await a('2027-03-04');
  expect(await estado()).toEqual(['VENCIDA', '60.00', true]);
  const resto = await pagar(id_partida, '40.00');
  expect((await estado()).slice(0, 2)).toEqual(['CUMPLIDA', '100.00']);
  expect((await s.revisar(resto.id)).status).toBe(200);
  expect((await estado()).slice(0, 2)).toEqual(['CUMPLIDA', '100.00']);
  expect((await s.conta(`cobros/${resto.id}/anular`, { motivo: 'Error' })).status).toBe(200);
  expect((await estado()).slice(0, 2)).toEqual(['VENCIDA', '60.00']);
  // El camino anterior de cobrar también cuenta.
  expect((await s.conta(`deudas/${s.a}/cobros`, { efectivo: '40.00' })).status).toBe(201);
  expect((await estado()).slice(0, 2)).toEqual(['CUMPLIDA', '100.00']);
  expect(parcial.estado).toBe('POR_REVISAR');

  // Vale la última; el historial las muestra todas, lo último primero.
  const nueva = { ...PROMESA, promesa_fecha: '2027-03-20', promesa_importe: '10.00' };
  expect((await anotar(nueva)).status).toBe(201);
  expect((await estado()).slice(0, 2)).toEqual(['VIGENTE', '0.00']);
  const historial = await s.leer(`deudas/${s.a}/gestiones`);
  expect(historial).toMatchObject({ alumno: { id: s.a }, promesa: { fecha: '2027-03-20', estado: 'VIGENTE' } });
  expect(historial.gestiones.map(({ promesa_importe }: Fila) => promesa_importe)).toEqual(['10.00', '100.00']);
  expect((await ver()).ultima_gestion).toEqual(historial.gestiones[0]);
});

it('a quién toca llamar hoy', async () => {
  await deudaAnterior(s, s.a, '300.00', '2026-12-01');
  await deudaAnterior(s, s.b, '50.00', '2027-02-20');
  const porLlamar = async () => {
    const { total, totales, alumnos } = await s.leer('deudas?llamar=hoy');
    expect(totales.por_llamar).toBe(total);
    expect((await s.leer('deudas')).totales.por_llamar).toBe(total);
    return alumnos.map(({ id }: Fila) => id);
  };
  // Más de 30 días sin que nadie le hable; el otro debe hace poco.
  expect(await porLlamar()).toEqual([s.a]);
  await anotar(LLAMADA);
  expect(await porLlamar()).toEqual([]);
  await a('2027-03-08');
  expect(await porLlamar()).toEqual([]);
  await a('2027-03-09');
  expect(await porLlamar()).toEqual([s.a]);
  // Quedaron en otro día: antes no, ese día sí, y también al que debe hace poco.
  await anotar({ ...LLAMADA, volver_el: '2027-03-12' });
  await anotar({ ...LLAMADA, volver_el: '2027-03-11' }, s.contador, s.b);
  await a('2027-03-10');
  expect(await porLlamar()).toEqual([]);
  await a('2027-03-12');
  expect((await porLlamar()).sort()).toEqual([s.a, s.b].sort());
  expect(error(await s.e.llamar('get', 'contabilidad/deudas?llamar=ayer', undefined, { usuario: s.contador }))[0]).toBe(
    400,
  );
});

it('qué se puede anotar', async () => {
  expect((await anotar(PROMESA)).status).toBe(422); // No debe nada.
  await deudaAnterior(s, s.a, '300.00', '2026-12-01');
  const malos: Array<[Fila, string]> = [
    [{ medio: 'CARTA' }, 'medio'],
    [{ resultado: undefined }, 'resultado'],
    [{ promesa_fecha: undefined }, 'promesa_fecha'],
    [{ promesa_fecha: '2027-02-28' }, 'promesa_fecha'],
    [{ promesa_fecha: '2027-02-30' }, 'promesa_fecha'],
    [{ promesa_importe: '300.01' }, 'promesa_importe'],
    [{ promesa_importe: '0' }, 'promesa_importe'],
    [{ promesa_importe: '-5' }, 'promesa_importe'],
    [{ volver_el: '2027-02-28' }, 'volver_el'],
    [{ fecha: '2027-03-02' }, 'fecha'],
    [{ nota: 'x'.repeat(301) }, 'nota'],
    [{ resultado: 'NO_PUEDE' }, 'promesa_fecha'],
    [{ otra: 1 }, 'otra'],
  ];
  for (const [datos, campo] of malos) {
    const { status, body } = await anotar({ ...PROMESA, ...datos });
    expect([datos, [400, 422].includes(status), body.error?.field]).toEqual([datos, true, campo]);
  }
  expect((await anotar(LLAMADA, s.contador, '999999999')).status).toBe(404);
  expect((await anotar(LLAMADA, s.contador, 'x')).status).toBe(404);
  expect((await s.leer(`deudas/${s.a}/gestiones`)).gestiones).toEqual([]);
  // Si no dijo cuánto, todo lo que debe; también lo que espera el check.
  await s.cobrarOk({ id_estudiante: s.a, renglones: [OTRO], debe: '20.00' }, s.contador2);
  expect((await anotar({ ...PROMESA, promesa_importe: undefined })).body.data.promesa_importe).toBe('320.00');
});

it('el mismo envío se guarda una vez, no se cambia después y no mueve dinero', async () => {
  await deudaAnterior(s, s.a, '300.00', '2026-12-01');
  const [{ asientos }] = await s.e.sql(`SELECT COUNT(*)::int AS asientos FROM contabilidad.transaccion`);
  const llave = clave();
  const envio = () =>
    s.e.llamar('post', `contabilidad/deudas/${s.a}/gestiones`, PROMESA, { usuario: s.contador, clave: llave });
  const [uno, dos] = await Promise.all([envio(), envio()]);
  expect([uno.status, dos.status, dos.body.data.id]).toEqual([201, 201, uno.body.data.id]);
  expect((await s.leer(`deudas/${s.a}/gestiones`)).gestiones).toHaveLength(1);
  // Sin la clave no se sabe si es otra gestión o la misma: no se guarda.
  const sinClave = await s.e.llamar('post', `contabilidad/deudas/${s.a}/gestiones`, PROMESA, { usuario: s.contador });
  expect([sinClave.status, sinClave.body.error.field]).toEqual([400, 'Idempotency-Key']);
  expect((await s.leer(`deudas/${s.a}/gestiones`)).gestiones).toHaveLength(1);
  for (const cambio of [
    `UPDATE contabilidad.gestion_cobranza SET nota = 'x'`,
    `DELETE FROM contabilidad.gestion_cobranza`,
  ]) {
    await expect(s.e.sql(cambio)).rejects.toThrow();
  }
  expect(await s.e.sql(`SELECT COUNT(*)::int AS asientos FROM contabilidad.transaccion`)).toEqual([{ asientos }]);
});

it('la anota quien cobra deudas; el cajero y coordinación no, y nadie sobre sí mismo', async () => {
  await deudaAnterior(s, s.a, '300.00', '2026-12-01');
  const administracion = await crearUsuario(s.e, ['ADMINISTRACION']);
  for (const quien of [s.contador, s.contador2, administracion, s.direccion]) {
    expect((await anotar(LLAMADA, quien)).status).toBe(201);
  }
  expect((await s.leer(`deudas/${s.a}/gestiones`)).gestiones).toHaveLength(4);
  const leer = (ruta: string, usuario: number) => s.e.llamar('get', `contabilidad/${ruta}`, undefined, { usuario });
  expect((await leer('deudas', s.coordinacion)).status).toBe(403);
  expect((await leer(`deudas/${s.a}/estado-de-cuenta`, s.coordinacion)).status).toBe(403);
  for (const quien of [s.cajero, s.coordinacion, s.ana]) {
    expect((await anotar(LLAMADA, quien)).status).toBe(403);
    expect((await leer(`deudas/${s.a}/gestiones`, quien)).status).toBe(403);
  }
  await s.e.sql(
    `INSERT INTO persona.persona_estudiante (id_persona, tipo, carrera, anio_ingreso) VALUES ($1, 'UNIVERSITARIO', 'Derecho', 2025)`,
    [s.contador],
  );
  expect(error(await anotar(LLAMADA, s.contador, String(s.contador)))).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
});
