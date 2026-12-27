import type { Fila } from '../etapa1/entorno';
import { error } from '../etapa4/cobros';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('cobro_correcciones');
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});

it('si un precio cambió desde que se vio el total, no se registra y dice el nuevo', async () => {
  const bien = await s.producto(5);
  const cuerpo = {
    ...{ id_estudiante: s.a, renglones: [{ tipo: 'PRODUCTO', id_bien: bien, cantidad: '2' }] },
    efectivo: '30.00',
  };
  const { total } = (await s.previa(cuerpo)).body.data;
  await s.e.sql(`UPDATE inventario.bien SET precio_referencia = precio_referencia - 1 WHERE id_bien = $1`, [bien]);
  const nuevo = (Number(total) - 2).toFixed(2);
  const viejo = await s.cobrar({ ...cuerpo, total_visto: total });
  expect(viejo.status).toBe(409);
  expect(viejo.body.error).toMatchObject({ code: 'TOTAL_CAMBIO', total: nuevo });
  // También si con el total nuevo faltaran billetes: primero, que el precio es otro.
  expect(error(await s.cobrar({ ...cuerpo, efectivo: '1.00', total_visto: total }))[1]).toBe('TOTAL_CAMBIO');
  expect(await s.e.sql(`SELECT 1 FROM contabilidad.cobro_caja`)).toEqual([]);
  expect(await s.enCaja()).toEqual({ efectivo: '0.00', qr: '0.00' });
  expect(await s.cobrarOk({ ...cuerpo, total_visto: nuevo })).toMatchObject({ total: nuevo });
});

it('no se da vuelto mientras un paquete queda debiendo', async () => {
  const paquete = await s.paquete(2, 60);
  const cuerpo = (efectivo: string, debe: string) => ({
    ...{ id_estudiante: s.a, renglones: [{ tipo: 'PAQUETE', id_paquete: paquete }], efectivo, debe },
  });
  const mal = await s.cobrar(cuerpo('50.00', '20.00'));
  expect(mal.status).toBe(422);
  expect(mal.body.error).toMatchObject({ code: 'PAGO_NO_CUADRA', field: 'debe', sobran: '10.00' });
  expect((await s.cobrar(cuerpo('50.00', '10.00'))).status).toBe(201);
});

it('el QR repartido: el cobro devuelve de cuánto fue y contabilidad ve con qué otros se comparte', async () => {
  const anticipo = (id_estudiante: string, importe: string, referencia_qr: string, qr_total?: string) =>
    s.cobrarOk({ id_estudiante, renglones: [{ tipo: 'ANTICIPO', importe }], qr: importe, referencia_qr, qr_total });
  const uno = await anticipo(s.a, '30.00', 'QR-HERMANOS', '80.00');
  expect(uno.pago).toMatchObject({ qr: '30.00', qr_total: '80.00' });
  expect((await s.leer(`cobros/${uno.id}`)).qr_compartido).toBeNull();
  const otro = await anticipo(s.b, '40.00', 'qr hermanos');
  expect(otro.pago.qr_total).toBe('80.00');
  const { qr_compartido } = await s.leer(`cobros/${uno.id}`);
  expect(qr_compartido).toMatchObject({ total: '80.00', disponible: '10.00' });
  expect(Object.keys(qr_compartido).sort()).toEqual(
    ['asignado', 'correccion', 'disponible', 'partes', 'referencia', 'total', 'total_escrito'].sort(),
  );
  expect(qr_compartido.partes).toMatchObject([
    { documento: uno.numero, tipo: 'COBRO', id: uno.id, importe: '30.00' },
    { documento: otro.numero, tipo: 'COBRO', id: otro.id, importe: '40.00' },
  ]);
  // Quien cobra ve el total que escribió, no con quién más se reparte.
  const suyo = await s.verCaja(`cobros/${uno.id}`);
  expect(suyo.pago.qr_total).toBe('80.00');
  expect(suyo).not.toHaveProperty('qr_compartido');
  // Corregir reenviando lo mismo no cambia el pago.
  const corregido = await s.caja(`cobros/${uno.id}/corregir`, {
    ...{ renglones: [{ tipo: 'ANTICIPO', importe: '30.00' }], qr: '30.00', referencia_qr: 'QR-HERMANOS' },
    ...{ qr_total: suyo.pago.qr_total, version_fila: suyo.version_fila },
  });
  expect(corregido.body.data.pago).toMatchObject({ qr: '30.00', qr_total: '80.00' });
  // Sin total escrito, no lo inventa.
  expect((await anticipo(s.a, '5.00', 'QR-SOLO')).pago.qr_total).toBeNull();
});

it('lo que espera el check separa lo pagado de lo rebajado, en todas partes', async () => {
  const { id_partida } = await s.deber(s.a, HORAS[0]);
  await s.cobrarOk({
    id_estudiante: s.a,
    renglones: [{ tipo: 'DEUDA', id_partida, importe: '40.00', rebaja: { importe: '5.00', motivo: 'Hermanos' } }],
    efectivo: '40.00',
  });
  expect((await s.caja('rebajas', { id_partida, importe: '3.00', motivo: 'Convenio' })).status).toBe(201);
  const partes = { por_revisar: '48.00', por_revisar_pagado: '40.00', por_revisar_rebajado: '8.00' };
  expect((await s.verCaja(`cobrar/alumnos/${s.a}`)).pendientes).toMatchObject([{ ...partes, saldo: '57.00' }]);
  expect(await s.leer(`deudas/${s.a}`)).toMatchObject({ ...partes, pendientes: [partes] });
  const { alumnos, totales } = await s.leer('deudas');
  expect(alumnos).toMatchObject([{ ...partes, debe: '57.00' }]);
  expect(totales).toMatchObject(partes);
});

it('elegir un tramo no deja en cero a los demás, y la hoja trae lo mismo que la pantalla', async () => {
  await s.deber(s.a, { ...HORAS[0], fecha: '2027-03-01' });
  await s.deber(s.b, { ...HORAS[1], fecha: '2027-03-29' }, '55.00');
  // Debe y además tiene a favor: son dos cosas, no una resta.
  const anticipo = { id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '20.00' }], efectivo: '20.00' };
  expect((await s.revisar((await s.cobrarOk(anticipo)).id)).status).toBe(200);
  await s.reloj('2027-04-20T09:00:00');
  const todos = await s.leer('deudas');
  const tramos = { de_0_a_30: '55.00', de_31_a_60: '105.00', de_61_a_90: '0.00', mas_de_90: '0.00' };
  expect(todos.totales).toMatchObject({ ...tramos, debe: '160.00', a_favor: '20.00', saldo: '140.00' });
  const { total, totales, alumnos } = await s.leer('deudas?tramo=de_31_a_60');
  expect([total, alumnos.map(({ id }: Fila) => id)]).toEqual([1, [s.a]]);
  expect(totales).toMatchObject({ ...tramos, debe: '105.00' });

  const { text } = await s.e.llamar('get', 'contabilidad/deudas/exportar', undefined, { usuario: s.contador });
  const [titulos, ...filas] = text
    .replace('\uFEFF', '')
    .trim()
    .split('\r\n')
    .map((fila) => fila.split(';').map((celda) => celda.replace(/^"|"$/g, '')));
  expect(titulos).toEqual(expect.arrayContaining(['debe', 'a_favor', 'por_revisar_pagado', 'por_revisar_rebajado']));
  expect(titulos).not.toContain('saldo');
  expect(filas).toHaveLength(2);
  filas.forEach((fila, i) => {
    for (const campo of ['debe', 'a_favor', ...Object.keys(tramos)]) {
      expect([campo, fila[titulos.indexOf(campo)]]).toEqual([campo, todos.alumnos[i][campo]]);
    }
  });
});
