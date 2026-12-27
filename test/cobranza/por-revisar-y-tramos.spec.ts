import { hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';
import type { Fila } from '../etapa1/entorno';
import { clave, LUNES } from '../etapa3/agenda';
import { abrirVentanilla, HORAS, Ventanilla } from '../cobro-unico/ventanilla';
import { deudaAnterior, leerCsv } from './cobranza';

jest.setTimeout(240000);

let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('cobranza_tramos');
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});

const deudaDe = async (id: string) =>
  (await s.leer('deudas')).alumnos.find((una: Fila) => una.id === id) as Fila | undefined;

it('un paquete que quedó debiendo se ve por revisar hasta su check, vendido en Cobrar o aparte', async () => {
  const vistos = async (debe: string, porRevisar: string, documentos: Fila[]) => {
    expect(await deudaDe(s.a)).toMatchObject({ debe, debe_por_revisar: porRevisar });
    for (const cuenta of [await s.verCaja(`cobrar/alumnos/${s.a}`), await s.leer(`deudas/${s.a}`)]) {
      expect(cuenta).toMatchObject({ debe_por_revisar: porRevisar, deudas_por_revisar: documentos });
    }
  };
  const renglones = [{ tipo: 'PAQUETE', id_paquete: await s.paquete() }];
  const cobro = await s.cobrarOk({ id_estudiante: s.a, renglones, efectivo: '200.00', debe: '300.00' });
  const deCobro = { tipo: 'PAQUETE', id_cobro: cobro.id, documento: cobro.numero, total: '500.00', debe: '300.00' };
  await vistos('0.00', '300.00', [deCobro]);
  const aparte = await s.soloVender(s.a, { efectivo: '100.00', debe: '400.00' });
  const deAparte = {
    tipo: 'PAQUETE',
    id_cobro: null,
    id_paquete_alumno: aparte.id,
    documento: aparte.numero,
    debe: '400.00',
  };
  await vistos('0.00', '700.00', [deCobro, deAparte]);
  const { text } = await s.e.llamar('get', 'contabilidad/deudas/exportar', undefined, { usuario: s.contador });
  expect(leerCsv(text).filas.map(({ saldo, por_revisar, tramo }) => [saldo, por_revisar, tramo])).toEqual([
    ['0.00', '300.00', 'Por revisar'],
    ['0.00', '400.00', 'Por revisar'],
  ]);

  expect((await s.revisar(cobro.id)).status).toBe(200);
  await vistos('300.00', '400.00', [deAparte]);
  expect((await s.confirmarPaquete(aparte)).status).toBe(200);
  await vistos('700.00', '0.00', []);
  expect((await s.leer('deudas')).libros).toMatchObject({ por_cobrar: '700.00', cuadra: true });
});

it('con un tramo elegido, lo que debe y lo que tiene a favor son de los mismos alumnos; y aparte, de todos', async () => {
  await deudaAnterior(s, s.a, '300.00', '2026-10-01');
  await deudaAnterior(s, s.b, '80.00', '2027-01-20');
  for (const [id_estudiante, importe] of [
    [s.a, '25.00'],
    [s.b, '10.00'],
  ]) {
    const cobro = await s.cobrarOk({ id_estudiante, renglones: [{ tipo: 'ANTICIPO', importe }], efectivo: importe });
    expect((await s.revisar(cobro.id)).status).toBe(200);
  }
  const todos = await s.leer('deudas');
  expect(todos.totales).toMatchObject({ debe: '380.00', a_favor: '35.00', saldo: '345.00' });
  expect(todos.totales_sin_tramo).toEqual({ total: 2, ...todos.totales });
  const { total, totales, totales_sin_tramo } = await s.leer('deudas?tramo=de_31_a_60');
  expect(total).toBe(1);
  expect(totales).toMatchObject({ debe: '80.00', a_favor: '10.00', saldo: '70.00', por_llamar: 1 });
  expect(totales_sin_tramo).toEqual(todos.totales_sin_tramo);
});

it('lo anulado, rechazado o reabierto se lista aparte, con quién, cuándo y por qué', async () => {
  const { id_partida } = await s.deber(s.a, HORAS[0]);
  const anticipo = { id_estudiante: s.b, renglones: [{ tipo: 'ANTICIPO', importe: '9.00' }], efectivo: '9.00' };
  const cobro = await s.cobrarOk(anticipo);
  expect((await s.revisar(cobro.id)).status).toBe(200);
  await s.contaOk(`cobros/${cobro.id}/anular`, { motivo: 'Cobro repetido' });
  const rebaja = (await s.caja('rebajas', { id_partida, importe: '4.00', motivo: 'Convenio' })).body.data;
  await s.contaOk(`rebajas/${rebaja.id}/rechazar`, { motivo: 'No hay convenio' });
  const partidas = [{ id_partida, importe: '5.00' }];
  const castigo = await s.contaOk('castigos', { id_estudiante: s.a, partidas, motivo: 'No paga' });
  await s.contaOk(`castigos/${castigo.id}/rechazar`, { motivo: 'Todavía puede pagar' }, s.direccion);
  const paquete = await s.soloVender(s.a);
  await s.contaOk(`paquetes/${paquete.id}/anular`, { motivo: 'Se arrepintió' });
  // Una clase cancelada que se deshace retira lo que se había declarado.
  const cita = await s.crear({ fecha: LUNES, hora_inicio: '10:00', hora_fin: '11:00' });
  const deAna = { usuario: s.ana, clave: clave() };
  const cancelar = { version: 1, motivo: 'AVISO_ALUMNO' };
  const { operacion } = await s.e.ok('post', `tutor/citas/${cita.id_cita}/cancelar`, cancelar, deAna);
  const clase = await s.declaracion(cita.id_cita);
  await s.e.ok('post', `tutor/operaciones/${operacion.id}/deshacer`, undefined, { usuario: s.ana });
  // El cierre mira el día del equipo, no el reloj de la prueba.
  await s.reloj(`${hoyLaPaz()}T10:00:00`);
  await s.cobrarOk(anticipo, s.cajero2);
  const cierre = await s.e.ok(
    'post',
    'caja/cierres',
    { efectivo_contado: 9, motivo_diferencia: 'Prueba' },
    { usuario: s.cajero2 },
  );
  await s.e.ok('post', `cierres-caja/${cierre.id_cierre}/reabrir`, { motivo: 'Recontar' }, { usuario: s.direccion });

  const { total, resumen, documentos } = await s.leer('por-revisar?estado=ANULADO');
  const de = (tipo: string) => documentos.find((uno: Fila) => uno.tipo === tipo);
  const esperado: Array<[string, Fila, string, string | null]> = [
    ['COBRO', cobro, 'ANULADO', 'Cobro repetido'],
    ['REBAJA', rebaja, 'RECHAZADA', 'No hay convenio'],
    ['CASTIGO', castigo, 'RECHAZADO', 'Todavía puede pagar'],
    ['PAQUETE', paquete, 'ANULADO', 'Se arrepintió'],
    ['CIERRE_CAJA', { id: cierre.id_cierre }, 'REABIERTO', 'Recontar'],
  ];
  for (const [tipo, { id }, estado, motivo] of esperado) {
    const instante = expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/);
    expect(de(tipo)).toMatchObject({ id: String(id), estado, acciones: [] });
    expect([tipo, de(tipo).anulado]).toEqual([tipo, { por: expect.stringMatching(/\S/), en: instante, motivo }]);
  }
  expect(de('CLASE')).toMatchObject({ id: clase.id, estado: 'RETIRADA', anulado: { por: expect.any(String) } });
  expect([total, resumen.COBRO.cantidad]).toEqual([6, 1]);
  const momentos = documentos.map(({ anulado }: Fila) => Date.parse(anulado.en));
  expect(momentos).toEqual([...momentos].sort((a, b) => b - a));
  // No se mezclan con las otras listas, y se filtran igual.
  for (const estado of ['POR_REVISAR', 'REVISADO']) {
    const lista = (await s.leer(`por-revisar?estado=${estado}`)).documentos;
    expect(lista.filter(({ id, tipo }: Fila) => id === cobro.id && tipo === 'COBRO')).toEqual([]);
    expect(lista.every(({ anulado }: Fila) => anulado === null)).toBe(true);
  }
  const filtro = `estado=ANULADO&tipo=COBRO&desde=${LUNES}&hasta=${LUNES}&persona=${s.b}`;
  expect((await s.leer(`por-revisar?${filtro}`)).documentos).toMatchObject([{ id: cobro.id }]);
  for (const malo of ['x', 'constructor']) {
    const { status } = await s.e.llamar('get', `contabilidad/por-revisar?estado=${malo}`, undefined, {
      usuario: s.contador,
    });
    expect([malo, status]).toEqual([malo, 400]);
  }
});
