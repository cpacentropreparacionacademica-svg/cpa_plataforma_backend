import type { Fila } from '../etapa1/entorno';
import { abrirVentanilla, HORAS, Ventanilla } from '../cobro-unico/ventanilla';
import { ANTERIOR, deudaAnterior, leerCsv } from './cobranza';

jest.setTimeout(240000);

let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('cobranza_reporte');
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});

const exportar = async (filtro = '') => {
  const { text, status } = await s.e.llamar('get', `contabilidad/deudas/exportar${filtro}`, undefined, {
    usuario: s.contador,
  });
  expect(status).toBe(200);
  return leerCsv(text);
};
const cts = (importe: string) => Math.round(Number(importe) * 100);

/** Deudas de cada tramo, un pago y una rebaja sin check, algo sin check y un saldo a favor. */
async function preparar() {
  const vieja = await deudaAnterior(s, s.a, '300.00', '2026-10-01');
  await deudaAnterior(s, s.b, '80.00', '2027-01-20');
  await s.deber(s.a, HORAS[0]);
  const renglon = {
    tipo: 'DEUDA',
    id_partida: vieja.id_partida,
    importe: '40.00',
    rebaja: { importe: '5.00', motivo: 'Hermanos' },
  };
  await s.cobrarOk({ id_estudiante: s.a, renglones: [renglon], efectivo: '40.00' });
  await s.cobrarOk(
    { id_estudiante: s.b, renglones: [{ ...ANTERIOR, importe: '70.00' }], efectivo: '10.00', debe: '60.00' },
    s.contador2,
  );
  const anticipo = { id_estudiante: s.b, renglones: [{ tipo: 'ANTICIPO', importe: '25.00' }], efectivo: '25.00' };
  expect((await s.revisar((await s.cobrarOk(anticipo)).id)).status).toBe(200);
  await s.conta(`deudas/${s.a}/gestiones`, {
    ...{ medio: 'LLAMADA', resultado: 'PROMETIO', promesa_fecha: '2027-03-05', promesa_importe: '100.00' },
  });
}

it('documento por documento, y su resumen cuadra con la pantalla y con el mayor', async () => {
  await preparar();
  const { titulos, filas, resumen } = await exportar('?orden=antiguedad');
  for (const campo of [
    'alumno',
    'telefono',
    'responsable',
    'telefono_responsable',
    'documento',
    'concepto',
    'fecha',
    'dias',
    'total',
    'pagado',
    'rebajado',
    'dado_por_perdido',
    'saldo',
    'por_revisar',
    'tramo',
    'ultimo_pago',
    'ultima_gestion',
    'promesa',
  ]) {
    expect(titulos).toContain(campo);
  }
  expect(filas).toMatchObject([
    {
      ...{ concepto: 'Clases de diciembre', fecha: '2026-10-01', dias: '151', total: '300.00', pagado: '0.00' },
      ...{ por_revisar_pagado: '40.00', por_revisar_rebajado: '5.00', saldo: '255.00', tramo: 'Más de 90 días' },
      ...{ ultimo_pago: '2027-03-01', ultima_gestion: '2027-03-01', promesa: '2027-03-05', estado_promesa: 'VIGENTE' },
    },
    { dias: '0', total: '105.00', saldo: '105.00', tramo: 'De 0 a 30 días' },
    { fecha: '2027-01-20', saldo: '80.00', tramo: 'De 31 a 60 días' },
    // Pagó Bs 10 de este: queda debiendo 60 y todavía no está en los libros.
    { total: '70.00', pagado: '10.00', saldo: '0.00', por_revisar: '60.00', tramo: 'Por revisar' },
  ]);
  const PARTES = ['pagado', 'rebajado', 'dado_por_perdido', 'por_revisar_pagado', 'por_revisar_rebajado', 'saldo'];
  for (const fila of filas) {
    expect([...PARTES, 'por_revisar'].reduce((suma, parte) => suma + cts(fila[parte]), 0)).toBe(cts(fila.total));
  }
  const { totales, libros } = await s.leer('deudas');
  expect(totales).toMatchObject({ debe: '440.00', debe_por_revisar: '60.00', a_favor: '25.00', saldo: '415.00' });
  // Quien suma una columna en Excel obtiene lo de la pantalla, sin mezclar lo que espera el check.
  const sumaDe = (columna: string) => filas.reduce((suma, fila) => suma + cts(fila[columna]), 0);
  expect(sumaDe('saldo')).toBe(cts(totales.debe));
  expect(sumaDe('por_revisar')).toBe(cts(totales.debe_por_revisar));
  expect(filas.filter(({ saldo, por_revisar }) => cts(saldo) > 0 && cts(por_revisar) > 0)).toEqual([]);
  expect(resumen.get('Total por cobrar')).toEqual(['3', totales.debe]);
  expect(resumen.get('De 0 a 30 días')).toEqual(['1', totales.de_0_a_30]);
  expect(resumen.get('De 31 a 60 días')).toEqual(['1', totales.de_31_a_60]);
  expect(resumen.get('De 61 a 90 días')).toEqual(['0', '0.00']);
  expect(resumen.get('Más de 90 días')).toEqual(['1', totales.mas_de_90]);
  expect(resumen.get('Quedó debiendo, por revisar (no está en los libros)')).toEqual(['1', '60.00']);
  // Con el mayor, sumado aquí aparte.
  const [{ mayor, de_alumnos }] = await s.e.sql(
    `SELECT SUM(m.debe - m.haber)::numeric(14,2)::text AS mayor, SUM(m.debe - m.haber) FILTER (WHERE c.codigo ~ 'E[0-9]+$')::numeric(14,2)::text AS de_alumnos
       FROM contabilidad.transaccion_movimiento_cuenta m JOIN contabilidad.cuenta c USING (id_cuenta) WHERE c.codigo LIKE '1.1.02.01.%'`,
  );
  expect(libros).toMatchObject({ total: mayor, de_alumnos, por_cobrar: '440.00', por_revisar: '45.00', cuadra: true });
  expect(cts(libros.de_alumnos) + cts(libros.sin_alumno)).toBe(cts(mayor));
  expect(resumen.get('Sin alumno asignado')).toEqual(['', libros.sin_alumno]);
  expect(resumen.get('Total en el mayor')).toEqual(['', mayor]);
  const descargas = await s.e.sql(`SELECT 1 FROM seguridad.auditoria WHERE accion = 'EXPORTAR'`);
  expect(descargas).toHaveLength(1);
});

it('con un filtro, el resumen es de lo que se descargó y lo demás sigue diciendo todo', async () => {
  await preparar();
  const { filas, resumen } = await exportar('?tramo=de_31_a_60');
  expect(filas.map(({ saldo, por_revisar }) => [saldo, por_revisar])).toEqual([
    ['80.00', '0.00'],
    ['0.00', '60.00'],
  ]);
  expect(resumen.get('Total por cobrar')).toEqual(['1', '80.00']);
  expect(resumen.get('Más de 90 días')).toEqual(['0', '0.00']);
  expect(resumen.get('Por cobrar')).toEqual(['', '440.00']);
  expect((await exportar('?search=nadie-se-llama-asi')).filas).toEqual([]);
});

it('una deuda sin check no se castiga ni se cobra, y su estado de cuenta la muestra aparte', async () => {
  await preparar();
  const [{ id }] = await s.e.sql(
    `SELECT id_partida::text AS id FROM contabilidad.partida_abierta WHERE id_estudiante = $1 AND entidad_tipo = 'ESTUDIANTE_CXC'`,
    [s.b],
  );
  const hoja = await s.leer(`deudas/${s.b}/estado-de-cuenta`);
  expect(hoja).toMatchObject({
    debe: '80.00',
    debe_por_revisar: '60.00',
    // Con lo que tiene a favor: 80 menos 25.
    ...{ saldo_final: '55.00', saldo_a_favor: { disponible: '25.00' } },
    hasta: '2027-03-01',
    desde: null,
  });
  const devuelve = { importe: '25.00', motivo: 'Lo pidió', fuera_de_caja: 'Lo entregó dirección' };
  expect((await s.conta(`deudas/${s.b}/devoluciones`, devuelve)).status).toBe(201);
  const partidas = [{ id_partida: id, importe: '80.01' }];
  expect((await s.conta('castigos', { id_estudiante: s.b, partidas, motivo: 'No paga' })).status).toBe(422);
});

it('el estado de cuenta entre dos fechas parte del saldo anterior y suma lo que pasó', async () => {
  await s.deber(s.a, { ...HORAS[0], fecha: '2027-03-01' });
  await s.deber(s.a, { ...HORAS[0], fecha: '2027-03-03' }, '55.00');
  await s.reloj('2027-03-10T09:00:00');
  const { pendientes } = await s.leer(`deudas/${s.a}`);
  const pago = {
    id_estudiante: s.a,
    renglones: [{ tipo: 'DEUDA', id_partida: pendientes[0].id, importe: '30.00' }],
    efectivo: '30.00',
  };
  expect((await s.revisar((await s.cobrarOk(pago)).id)).status).toBe(200);
  const hoja = (filtro: string) => s.leer(`deudas/${s.a}/estado-de-cuenta${filtro}`);
  const todo = await hoja('');
  expect(todo).toMatchObject({ alumno: { id: s.a }, saldo_anterior: '0.00', saldo_final: '130.00', debe: '130.00' });
  const tramo = await hoja('?desde=2027-03-02&hasta=2027-03-05');
  expect(tramo).toMatchObject({ saldo_anterior: '105.00', saldo_final: '160.00', debe: '130.00' });
  for (const { saldo_anterior, cargos, abonos, saldo_final } of [todo, tramo, await hoja('?desde=2027-03-04')]) {
    expect(cts(saldo_anterior) + cts(cargos) - cts(abonos)).toBe(cts(saldo_final));
  }
  expect(tramo.movimientos.every(({ fecha }: Fila) => fecha === '2027-03-03')).toBe(true);
  for (const malo of ['?desde=2027-03-05&hasta=2027-03-02', '?desde=x', '?otro=1']) {
    const { status } = await s.e.llamar('get', `contabilidad/deudas/${s.a}/estado-de-cuenta${malo}`, undefined, {
      usuario: s.contador,
    });
    expect([malo, status]).toEqual([malo, 400]);
  }
});

it('la ficha y el estado de cuenta dicen a quién llamar, tenga o no responsable y deba o no', async () => {
  await s.e.sql(`UPDATE persona.persona SET telefono = '70000001' WHERE id_persona = $1`, [s.a]);
  await s.e.sql(
    `WITH p AS (INSERT INTO persona.persona (nombres, apellidos, telefono) VALUES ('Rosa', 'De Prueba', ' 70000002 ') RETURNING id_persona),
          f AS (INSERT INTO persona.persona_padre (id_persona) SELECT id_persona FROM p RETURNING id_padre)
     INSERT INTO persona.estudiante_padre (id_padre, id_estudiante) SELECT id_padre, $1 FROM f`,
    [s.a],
  );
  await s.e.sql(`UPDATE persona.persona SET telefono = NULL WHERE id_persona = $1`, [s.b]);
  const responsable = { nombre: 'Rosa De Prueba', telefono: '70000002' };
  const revisar = async () => {
    for (const ruta of ['', '/estado-de-cuenta']) {
      expect(await s.leer(`deudas/${s.a}${ruta}`)).toMatchObject({ telefono: '70000001', responsable });
      expect(await s.leer(`deudas/${s.b}${ruta}`)).toMatchObject({ telefono: null, responsable: null });
    }
  };
  await revisar();
  await deudaAnterior(s, s.a, '30.00', '2027-01-20');
  await deudaAnterior(s, s.b, '20.00', '2027-01-20');
  await revisar();
  expect((await s.leer('deudas')).alumnos).toMatchObject([
    { id: s.a, telefono: '70000001', responsable },
    { id: s.b, telefono: null, responsable: null },
  ]);
});

it('la hoja de la familia se entiende sin conocer el sistema y no lleva motivos ni notas internas', async () => {
  const SECRETO = 'SECRETO';
  await deudaAnterior(s, s.a, '300.00', '2026-12-01');
  const { id_partida } = await s.deber(s.a, HORAS[0]);
  const bien = await s.producto();
  const catalogo = await s.paquete();
  const cobrar = async (cuerpo: Fila) => {
    const cobro = await s.cobrarOk({ id_estudiante: s.a, es_otra: true, ...cuerpo }, s.contador2);
    expect((await s.revisar(cobro.id)).status).toBe(200);
    return cobro;
  };
  const llevado = [
    { tipo: 'PRODUCTO', id_bien: bien, cantidad: '1', precio: '45.00' },
    { tipo: 'PAQUETE', id_paquete: catalogo },
    { ...ANTERIOR, clase: 'OTRO', concepto: 'Fotocopias', importe: '20.00' },
  ];
  await cobrar({ renglones: llevado, debe: '565.00', observacion: SECRETO });
  const rebaja = { importe: '5.00', motivo: SECRETO };
  await cobrar({ renglones: [{ tipo: 'DEUDA', id_partida, importe: '30.00', rebaja }], efectivo: '30.00' });
  // Antes del anticipo: a quien tiene dinero a su favor no se le castiga.
  const partidas = [{ id_partida, importe: '4.00' }];
  const castigo = await s.contaOk('castigos', { id_estudiante: s.a, partidas, motivo: SECRETO });
  await s.contaOk(`castigos/${castigo.id}/aprobar`, {}, s.direccion);
  await cobrar({ renglones: [{ tipo: 'ANTICIPO', importe: '50.00' }], efectivo: '50.00' });
  await s.contaOk(`deudas/${s.a}/cobros`, { efectivo: '0.00', saldo_a_favor: '10.00', observacion: SECRETO });
  const anulado = await cobrar({ renglones: [{ tipo: 'DEUDA', id_partida, importe: '7.00' }], efectivo: '7.00' });
  await s.contaOk(`cobros/${anulado.id}/anular`, { motivo: SECRETO });
  const sola = (await s.caja('rebajas', { id_partida, importe: '3.00', motivo: SECRETO })).body.data;
  await s.contaOk(`rebajas/${sola.id}/revisar`, { version_fila: sola.version_fila });
  await s.contaOk(`deudas/${s.a}/gestiones`, { medio: 'LLAMADA', resultado: 'RECLAMA', nota: SECRETO });
  // Y una que todavía espera el check.
  const renglones = [{ ...ANTERIOR, importe: '15.00', fecha_origen: '2026-11-05' }];
  await s.cobrarOk({ id_estudiante: s.a, renglones, debe: '15.00' }, s.contador2);

  const hoja = await s.leer(`deudas/${s.a}/estado-de-cuenta`);
  const deuda = 'Deuda anterior: Clases de diciembre, del 01/12/2026';
  const dichos = hoja.movimientos.map(({ concepto }: Fila) => concepto);
  const nombre = (await s.e.sql(`SELECT nombre FROM inventario.bien WHERE id_bien = $1`, [bien]))[0].nombre;
  expect(new Set(dichos)).toEqual(
    new Set([
      ...[deuda, expect.stringMatching(/^Clase de .+ del 01\/03\/2027$/), `Compra: ${nombre}`],
      ...['Paquete de horas: Diez horas', 'Fotocopias', 'Pago recibido y rebaja', 'Pago por adelantado'],
      ...['Uso de su saldo a favor', 'Pago recibido', 'Se anuló este documento', 'Rebaja', 'Ajuste de su deuda'],
    ]),
  );
  expect(hoja.pendientes[0]).toMatchObject({ concepto: deuda, fecha: '2026-12-01' });
  // La clase se pagó en parte, se rebajó en parte y otra parte se dio por perdida: el reporte no lo mezcla.
  const { text } = await s.e.llamar('get', 'contabilidad/deudas/exportar', undefined, { usuario: s.contador });
  const clase = leerCsv(text).filas.find(({ concepto }) => concepto.includes('clase del'));
  expect(clase).toMatchObject({
    total: '105.00',
    pagado: '30.00',
    rebajado: '8.00',
    dado_por_perdido: '4.00',
    saldo: '63.00',
  });
  expect(hoja.pendientes.every(({ concepto }: Fila) => dichos.includes(concepto))).toBe(true);
  expect(hoja.deudas_por_revisar).toMatchObject([{ concepto: 'Deuda anterior: Clases de diciembre, del 05/11/2026' }]);
  expect(JSON.stringify(hoja)).not.toContain(SECRETO);
  expect(cts(hoja.saldo_anterior) + cts(hoja.cargos) - cts(hoja.abonos)).toBe(cts(hoja.saldo_final));
});
