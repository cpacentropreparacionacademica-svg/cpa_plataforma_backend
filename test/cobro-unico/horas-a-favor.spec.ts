import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { abrirVentanilla, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('cobro_horas');
});
afterEach(async () => {
  await s.cuadra().finally(() => s.e.cerrar());
});

const motivo = 'Se muda de ciudad';
const pedir = (id_paquete: string, usuario = s.contador) => s.conta('horas-a-favor', { id_paquete, motivo }, usuario);
const pedido = async (id: string) => (await pedir(id)).body.data as Fila;
const resolver = (que: 'aprobar' | 'rechazar', { id, version_fila }: Fila, usuario = s.contador2) =>
  s.conta(`horas-a-favor/${String(id)}/${que}`, { version_fila }, usuario);
const aFavor = async (id = s.a) =>
  (await s.e.sql(`SELECT contabilidad.fn_saldo_a_favor($1, '2027-03-31')::numeric(12,2)::text AS saldo`, [id]))[0]
    .saldo;
/** Diez horas por Bs 350 con una clase de noventa minutos ya cerrada, con check o sin él. */
const usado = async (confirmada = true, venta: Fila = {}) => {
  const paquete = await s.vender(s.a, { minutos: 600, precio: '350.00', efectivo: '350.00', ...venta });
  const declarada = await s.dictar([{ id: s.a, minutos_paquete: 90 }]);
  if (confirmada) expect((await s.confirmar(declarada)).status).toBe(200);
  return { paquete, declarada };
};

it('lo libre pasa a su favor por lo que costó, con motivo y check de otro, y se devuelve en efectivo', async () => {
  const { paquete } = await usado();
  expect((await s.leer(`paquetes/${paquete.id}`)).acciones).toContain('PASAR_A_FAVOR');
  const documento = await pedido(paquete.id);
  // 510 de 600 minutos: los noventa usados costaron 52.50.
  expect(documento).toMatchObject({
    ...{ minutos: 510, valor: '297.50', estado: 'PROPUESTO', a_favor: null, motivo, acciones: [] },
    paquete: { id: paquete.id },
  });
  expect(documento.numero).toMatch(/^HF-/);
  // Pedirlo no quita nada: hasta el check, las horas siguen siendo suyas.
  expect(await s.leer(`paquetes/${paquete.id}`)).toMatchObject({
    disponibles: 510,
    horas_a_favor: { id: documento.id },
  });
  expect(await aFavor()).toBe('0.00');
  expect(error(await pedir(paquete.id))).toEqual([409, 'YA_EXISTE']);
  expect(error(await resolver('aprobar', documento, s.contador))[0]).toBe(403);
  const [fila] = (await s.leer('por-revisar?tipo=HORAS_A_FAVOR', s.contador2)).documentos;
  expect(fila).toMatchObject({
    id: documento.id,
    importe: '297.50',
    concepto: motivo,
    acciones: ['REVISAR', 'RECHAZAR'],
  });
  const check = { documentos: [{ tipo: 'HORAS_A_FAVOR', id: documento.id, version_fila: fila.version_fila }] };
  expect((await s.conta('por-revisar/check', check, s.contador2)).body.data).toMatchObject({ fallidos: [] });
  expect(await aFavor()).toBe('297.50');
  const quedo = await s.leer(`paquetes/${paquete.id}`);
  expect(quedo).toMatchObject({ estado: 'AGOTADO', usados: 90, vencidos: 0, a_favor: 510, disponibles: 0 });
  expect(quedo.kardex.at(-1)).toMatchObject({ tipo: 'A_FAVOR', minutos: 510, valor: '297.50' });
  const cuerpo = { importe: '297.50', motivo, fuera_de_caja: 'Lo entregó dirección' };
  expect((await s.conta(`deudas/${s.a}/devoluciones`, cuerpo)).status).toBe(201);
  expect(await aFavor()).toBe('0.00');
});

it('no toca lo reservado, y si algo cambió antes del check hay que pedirlo otra vez', async () => {
  const { paquete, declarada } = await usado(false);
  const documento = await pedido(paquete.id);
  expect(documento).toMatchObject({ minutos: 510, valor: '297.50' });
  await s.dictar([{ id: s.a, minutos_paquete: 60 }], { fecha: '2027-03-02', fin: '16:00' });
  const cambio = await resolver('aprobar', documento);
  expect(error(cambio)).toEqual([409, 'HORAS_CAMBIARON']);
  expect(cambio.body.error).toMatchObject({ minutos: 450 });
  expect((await resolver('rechazar', documento)).body.data).toMatchObject({ estado: 'RECHAZADO' });
  expect((await resolver('aprobar', await pedido(paquete.id))).body.data).toMatchObject({ a_favor: '262.50' });
  // Las reservadas siguen para su clase.
  expect((await s.confirmar(declarada)).status).toBe(200);
  expect(error(await pedir(paquete.id))).toEqual([409, 'PAQUETE_CERRADO']);
});

it('lo que todavía debe por el paquete baja primero', async () => {
  const { paquete } = await usado(true, { efectivo: '250.00', debe: '100.00' });
  expect((await resolver('aprobar', await pedido(paquete.id))).body.data).toMatchObject({
    ...{ valor: '297.50', a_deuda: '100.00', a_favor: '197.50' },
  });
  expect(await aFavor()).toBe('197.50');
  expect((await s.verCaja(`cobrar/alumnos/${s.a}`)).debe).toBe('0.00');
});

it('revertir su asiento le devuelve las horas; si ya usó ese dinero, no se puede', async () => {
  const { paquete } = await usado();
  const { id_asiento } = (await resolver('aprobar', await pedido(paquete.id))).body.data;
  const devolucion = (
    await s.conta(`deudas/${s.a}/devoluciones`, { importe: '10.00', motivo, fuera_de_caja: 'Lo entregó dirección' })
  ).body.data;
  const revertir = () => s.conta(`transaccion/${id_asiento}/revert`, { motivo }, s.contador2);
  expect((await revertir()).status).toBe(409);
  expect((await s.conta(`devoluciones/${devolucion.id}/anular`, { motivo })).status).toBe(200);
  expect((await revertir()).status).toBeLessThan(300);
  expect(await aFavor()).toBe('0.00');
  expect(await s.leer(`paquetes/${paquete.id}`)).toMatchObject({
    usados: 90,
    a_favor: 0,
    vencidos: 0,
    disponibles: 510,
  });
});

it('no se pide sin check de la venta, ni con una clase dada sin cerrar', async () => {
  const nuevo = await s.soloVender(s.a, { minutos: 90, precio: '90.00', efectivo: '90.00' });
  expect(error(await pedir(nuevo.id))).toEqual([409, 'PAQUETE_POR_CONFIRMAR']);
  const paquete = await s.vender(s.a, { minutos: 60, precio: '60.00', efectivo: '60.00' });
  await s.crear({ hora_inicio: '15:00', hora_fin: '16:30' });
  const otro = await s.vender(s.a, { minutos: 90, precio: '80.00', efectivo: '80.00' });
  expect((await previsto(otro.id)).enCaja).toMatchObject({ a_favor: '80.00' });
  expect(await previsto(nuevo.id)).toEqual({ paquete: null, enCaja: null });
  expect((await pedir(paquete.id)).status).toBe(201);
  await s.reloj('2027-03-01T17:00:00');
  expect(await previsto(otro.id)).toEqual({ paquete: null, enCaja: null });
  const [{ id_horas_a_favor: id }] = await s.e.sql(`SELECT id_horas_a_favor FROM contabilidad.horas_a_favor`);
  expect(error(await resolver('aprobar', { id, version_fila: 1 }))).toEqual([409, 'CLASE_SIN_CERRAR']);
});

it('dos checks, o el check y una clase que las usa a la vez: esas horas salen una sola vez', async () => {
  const { paquete } = await usado();
  const documento = await pedido(paquete.id);
  const dos = await Promise.all([resolver('aprobar', documento), resolver('aprobar', documento)]);
  expect(dos.map(({ status }) => status).sort()).toEqual([200, 409]);
  expect(await aFavor()).toBe('297.50');
});

// ── Solo lo que pagó de verdad ──────────────────────────────────────────────────────────

/** Un paquete de diez horas por Bs 400, sin usar, del que quedó debiendo `debe`. */
const debiendo = async (debe: string) => {
  const efectivo = (400 - Number(debe)).toFixed(2);
  const { id } = await s.vender(s.a, { minutos: 600, precio: '400.00', efectivo, debe });
  const [{ id_partida }] = await s.e.sql(`SELECT id_partida::text FROM contabilidad.fn_deuda_de_paquete($1)`, [id]);
  return { id: id as string, id_partida: id_partida as string };
};
const castigar = async (id_partida: string, importe: string) => {
  const cuerpo = { id_estudiante: s.a, partidas: [{ id_partida, importe }], motivo };
  return (await s.contaOk('castigos', cuerpo)) as Fila;
};
const aprobarCastigo = ({ id }: Fila) => s.contaOk(`castigos/${String(id)}/aprobar`, {}, s.direccion);
const pagar = (id_partida: string, importe: string, rebaja?: Fila) =>
  s.cobrarOk({
    id_estudiante: s.a,
    renglones: [{ tipo: 'DEUDA', id_partida, importe, ...(rebaja && { rebaja }) }],
    efectivo: importe,
  });
/** Lo que se ve antes de pedirlo, en el paquete y al cobrar. */
const previsto = async (id: string) => {
  const { paquetes_vigentes } = await s.verCaja(`cobrar/alumnos/${s.a}`);
  const enCaja = paquetes_vigentes.find((uno: Fila) => uno.id === id)?.previsto;
  return { paquete: (await s.leer(`paquetes/${id}`)).previsto, enCaja };
};
/** Pide y aprueba. Si nada cambió, queda justo lo que se veía antes de pedirlo. */
const pasar = async (id: string) => {
  const antes = await previsto(id);
  const documento = await pedido(id);
  expect(antes).toEqual({ paquete: documento.previsto, enCaja: documento.previsto });
  expect(await previsto(id)).toEqual({ paquete: null, enCaja: null });
  const hecho = (await resolver('aprobar', documento)).body.data as Fila;
  const { a_deuda, perdonado, a_favor } = hecho;
  expect(documento.previsto).toEqual({ a_deuda, perdonado, a_favor, pendientes: [] });
  return hecho;
};
const revertir = (id: unknown) => s.conta(`transaccion/${String(id)}/revert`, { motivo }, s.contador2);

it('lo castigado no es dinero: si no pagó nada, nada queda a su favor; si pagó una parte, solo esa', async () => {
  const nada = await debiendo('400.00');
  await aprobarCastigo(await castigar(nada.id_partida, '400.00'));
  expect(error(await pedir(nada.id))).toEqual([409, 'HORAS_SIN_PAGAR']);
  expect(await previsto(nada.id)).toEqual({ paquete: null, enCaja: null });
  const parte = await debiendo('300.00');
  const castigo = await castigar(parte.id_partida, '300.00');
  const espera = await pedir(parte.id);
  expect(error(espera)).toEqual([409, 'DEUDA_SIN_RESOLVER']);
  const propuesto = [{ tipo: 'CASTIGO', id: castigo.id, numero: castigo.numero }];
  expect(espera.body.error.pendientes).toEqual(propuesto);
  // En caja se sabe que falta algo, no que se propuso dar la deuda por perdida.
  const reservado = [{ tipo: 'CONTABILIDAD', id: null, numero: null }];
  const reparto = { a_deuda: '300.00', perdonado: '0.00', a_favor: '100.00' };
  expect(await previsto(parte.id)).toEqual({
    paquete: { ...reparto, pendientes: propuesto },
    enCaja: { ...reparto, pendientes: reservado },
  });
  const enCaja = await pedir(parte.id, s.cajero);
  expect(enCaja.body.error).toMatchObject({ code: 'DEUDA_SIN_RESOLVER', pendientes: reservado });
  expect(JSON.stringify(enCaja.body)).not.toContain(castigo.numero);
  await aprobarCastigo(castigo);
  const documento = await pedido(parte.id);
  expect(documento).toMatchObject({
    ...{ valor: '400.00', a_favor: null, perdonado: null },
    previsto: { a_deuda: '0.00', perdonado: '300.00', a_favor: '100.00', pendientes: [] },
  });
  const hecho = (await resolver('aprobar', documento)).body.data;
  expect(hecho).toMatchObject({ a_deuda: '0.00', perdonado: '300.00', a_favor: '100.00', previsto: null });
  expect(await aFavor()).toBe('100.00');
  // Ya entregó esas horas: lo castigado de ellas no se le vuelve a cobrar. Lo del otro paquete, sí.
  const { castigadas } = await s.verCaja(`cobrar/alumnos/${s.a}`);
  expect(castigadas).toMatchObject([{ saldo: '400.00' }]);
  const renglones = [{ tipo: 'CASTIGADA', id_castigo: castigo.id, importe: '10.00' }];
  expect(error(await s.cobrar({ id_estudiante: s.a, renglones, efectivo: '10.00' }))).toEqual([
    422,
    'PAGO_MAYOR_A_LA_DEUDA',
  ]);
  // Y el castigo que las respalda no se deshace mientras tanto.
  const [{ asiento }] = await s.e.sql(
    `SELECT id_transaccion::text AS asiento FROM contabilidad.castigo_deuda WHERE id_castigo = $1`,
    [castigo.id],
  );
  expect(error(await revertir(asiento))).toEqual([409, 'HORAS_YA_A_FAVOR']);
  expect((await revertir(hecho.id_asiento)).status).toBeLessThan(300);
  expect((await revertir(asiento)).status).toBeLessThan(300);
});

it('lo rebajado tampoco, y no se deshace el cobro ni la rebaja que lo respaldan', async () => {
  const { id, id_partida } = await debiendo('400.00');
  const cobro = await pagar(id_partida, '390.00', { importe: '10.00', motivo });
  const espera = await pedir(id);
  expect(error(espera)).toEqual([409, 'DEUDA_SIN_RESOLVER']);
  expect(espera.body.message).toContain(cobro.numero);
  expect((await s.revisar(cobro.id)).status).toBe(200);
  const hecho = await pasar(id);
  expect(hecho).toMatchObject({ a_deuda: '0.00', perdonado: '10.00', a_favor: '390.00' });
  expect(await aFavor()).toBe('390.00');
  expect(error(await s.conta(`cobros/${cobro.id}/anular`, { motivo }))).toEqual([409, 'HORAS_YA_A_FAVOR']);
  expect((await revertir(hecho.id_asiento)).status).toBeLessThan(300);
  expect((await s.conta(`cobros/${cobro.id}/anular`, { motivo })).status).toBe(200);
  // Una rebaja sola, después de pagar el resto.
  const sola = (await s.caja('rebajas', { id_partida, importe: '10.00', motivo })).body.data;
  expect(error(await pedir(id))).toEqual([409, 'DEUDA_SIN_RESOLVER']);
  await s.contaOk(`rebajas/${sola.id}/revisar`, { version_fila: sola.version_fila });
  expect(await pasar(id)).toMatchObject({ a_deuda: '390.00', perdonado: '10.00', a_favor: '0.00' });
  expect(await aFavor()).toBe('0.00');
  expect((await s.verCaja(`cobrar/alumnos/${s.a}`)).debe).toBe('0.00');
});

it('se vuelve a contar al dar el check, no solo al pedirlo', async () => {
  const { id, id_partida } = await debiendo('400.00');
  const documento = await pedido(id);
  expect(documento.previsto).toMatchObject({ a_deuda: '400.00', a_favor: '0.00' });
  const cobro = await pagar(id_partida, '400.00');
  expect(error(await resolver('aprobar', documento))).toEqual([409, 'DEUDA_SIN_RESOLVER']);
  expect((await s.leer(`horas-a-favor/${documento.id}`)).previsto.pendientes).toMatchObject([{ id: cobro.id }]);
  expect((await s.conta(`cobros/${cobro.id}/anular`, { motivo })).status).toBe(200);
  await aprobarCastigo(await castigar(id_partida, '400.00'));
  expect(error(await resolver('aprobar', documento))).toEqual([409, 'HORAS_SIN_PAGAR']);
  expect(await aFavor()).toBe('0.00');
});

it('lo castigado que al final pagó sí es dinero, y ese pago ya no se anula', async () => {
  const { id, id_partida } = await debiendo('300.00');
  const castigo = await castigar(id_partida, '300.00');
  await aprobarCastigo(castigo);
  const cobro = await s.cobrarOk({
    id_estudiante: s.a,
    renglones: [{ tipo: 'CASTIGADA', id_castigo: castigo.id, importe: '120.00' }],
    efectivo: '120.00',
  });
  expect(error(await pedir(id))).toEqual([409, 'DEUDA_SIN_RESOLVER']);
  expect((await s.revisar(cobro.id)).status).toBe(200);
  expect(await pasar(id)).toMatchObject({ perdonado: '180.00', a_favor: '220.00' });
  expect(error(await s.conta(`cobros/${cobro.id}/anular`, { motivo }))).toEqual([409, 'HORAS_YA_A_FAVOR']);
});

it('pagado en partes, con QR, con saldo a favor y con recibo: todo eso es dinero', async () => {
  const anticipo = await s.cobrarOk({
    id_estudiante: s.a,
    renglones: [{ tipo: 'ANTICIPO', importe: '100.00' }],
    efectivo: '100.00',
  });
  expect((await s.revisar(anticipo.id)).status).toBe(200);
  const venta = await s.cobrarOk({
    id_estudiante: s.a,
    renglones: [{ tipo: 'PAQUETE', id_paquete: await s.paquete(10, 400) }],
    ...{ efectivo: '50.00', saldo_a_favor: '100.00', debe: '250.00', es_otra: true },
  });
  expect((await s.revisar(venta.id)).status).toBe(200);
  const [{ id }] = await s.e.sql(`SELECT id_paquete_alumno::text AS id FROM contabilidad.paquete_alumno`);
  const [{ id_partida }] = await s.e.sql(`SELECT id_partida::text FROM contabilidad.fn_deuda_de_paquete($1)`, [id]);
  const porQr = await s.cobrarOk({
    id_estudiante: s.a,
    renglones: [{ tipo: 'DEUDA', id_partida, importe: '90.00' }],
    ...{ qr: '90.00', referencia_qr: 'HF-90' },
  });
  expect((await s.revisar(porQr.id)).status).toBe(200);
  await s.contaOk(`deudas/${s.a}/cobros`, { efectivo: '60.00' });
  // Pagó 300 de 400: la deuda que queda baja primero.
  const hecho = await pasar(id);
  expect(hecho).toMatchObject({ a_deuda: '100.00', perdonado: '0.00', a_favor: '300.00' });
  const conQr = await s.conta(`cobros/${porQr.id}/anular`, { motivo, qr_a_favor: true });
  expect(error(conQr)).toEqual([409, 'HORAS_YA_A_FAVOR']);
});

it('vendido más barato, vale lo que pagó; y en un cobro con otra deuda, solo cuenta la del paquete', async () => {
  const id_paquete = await s.paquete(4, 100);
  const id_bien = await s.producto(5);
  const renglones = [
    { tipo: 'PAQUETE', id_paquete },
    { tipo: 'PRODUCTO', id_bien, cantidad: '1' },
  ];
  const { total } = await s.previa({ id_estudiante: s.a, renglones }).then(({ body }) => body.data);
  const cobro = await s.cobrarOk({ id_estudiante: s.a, renglones, debe: total });
  expect((await s.revisar(cobro.id)).status).toBe(200);
  const [{ id }] = await s.e.sql(`SELECT id_paquete_alumno::text AS id FROM contabilidad.paquete_alumno`);
  expect(await pasar(id)).toMatchObject({ a_deuda: '100.00', a_favor: '0.00' });
  expect((await s.verCaja(`cobrar/alumnos/${s.a}`)).debe).toBe((Number(total) - 100).toFixed(2));
  const barato = await s.vender(s.a, { minutos: 600, precio: '250.00', efectivo: '250.00' });
  expect(await pasar(barato.id)).toMatchObject({ valor: '250.00', a_favor: '250.00' });
});

it('dos entregas del mismo paquete se revierten en orden, y nada más queda trabado', async () => {
  const { id, id_partida } = await debiendo('100.00');
  await aprobarCastigo(await castigar(id_partida, '100.00'));
  await s.dictar([{ id: s.a, minutos_paquete: 90, debe: '0.00' }]);
  const primera = await pasar(id);
  expect(primera).toMatchObject({ perdonado: '100.00' });
  // La clase se devuelve y se cancela: sus horas vuelven al paquete, y también se entregan.
  for (const [paso, cuerpo] of [
    ['volver-a-programada', { motivo }],
    ['cancelar', { motivo: 'ERROR_AGENDA' }],
  ] as const) {
    const [cita] = await s.e.sql(
      `SELECT id_cita::text AS id, version_registro AS version FROM servicios_educativos.cita`,
    );
    const opciones = { usuario: s.coordinacion, clave: clave() };
    await s.e.ok('post', `agenda/citas/${cita.id}/${paso}`, { version: cita.version, ...cuerpo }, opciones);
  }
  const segunda = await pasar(id);
  const trabada = await revertir(primera.id_asiento);
  expect(error(trabada)).toEqual([409, 'HORAS_YA_A_FAVOR']);
  expect(trabada.body.error.horas_a_favor).toEqual([segunda.numero]);
  // Mientras tanto, lo demás del alumno se anula como siempre.
  const otro = await s.cobrarOk({
    ...{ id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '5.00' }], efectivo: '5.00' },
  });
  expect((await s.revisar(otro.id)).status).toBe(200);
  expect((await s.conta(`cobros/${otro.id}/anular`, { motivo })).status).toBe(200);
  for (const { id_asiento } of [segunda, primera]) expect((await revertir(id_asiento)).status).toBeLessThan(300);
});
