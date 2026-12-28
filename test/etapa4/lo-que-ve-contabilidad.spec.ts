import type { Fila } from '../etapa1/entorno';
import { clave, LUNES } from '../etapa3/agenda';
import { Cobros, crearCobros, error } from './cobros';

jest.setTimeout(240000);

let s: Cobros;
let a: string;
let b: string;
beforeEach(async () => {
  s = await crearCobros('lo_que_ve');
  [a, b] = s.alumnos;
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});
const TARDE = { inicio: '17:00', fin: '18:30' };
const contar = (d: Fila, efectivo: string, qr: string) =>
  s.e.ok(
    'put',
    `contabilidad/declaraciones/${d.id}/recibido`,
    { version_fila: d.version_fila, efectivo_recibido: efectivo, qr_recibido: qr },
    { usuario: s.contador },
  );
const linea = (d: Fila, concepto: string) => d.asiento_propuesto.lineas.find((l: Fila) => l.concepto === concepto);

/** Ningún importe sale como «0» o «12.5»: siempre con dos decimales. */
const SIN_DECIMALES = /^-?\d+(\.\d)?$/;
const IMPORTES =
  /^(saldo|a_favor|total|reservado|disponible|importe|pagado|usado|queda|cargo|abono|efectivo|qr|debe|haber|precio|por_.*|de_\d.*|mas_de_90|.*_(deuda|recibido|paquete|alumnos|tutores|rendir|usar|pagar|poder|favor)|faltante|asignado)$/;
function sinDecimales(valor: unknown, ruta = ''): string[] {
  if (Array.isArray(valor)) return valor.flatMap((uno, i) => sinDecimales(uno, `${ruta}[${i}]`));
  if (valor === null || typeof valor !== 'object') return [];
  return Object.entries(valor).flatMap(([llave, uno]) =>
    typeof uno === 'string' && IMPORTES.test(llave) && SIN_DECIMALES.test(uno)
      ? [`${ruta}.${llave}=${uno}`]
      : sinDecimales(uno, `${ruta}.${llave}`),
  );
}

describe('Confirmar con diferencia', () => {
  it('pide por qué, lo guarda y lo muestra en su historial; si coincide, no guarda nada', async () => {
    const declarada = await s.dictar([{ id: a, efectivo: '105.00' }]);
    const corto = { efectivo_recibido: '95.00', motivo_diferencia: undefined };
    const sinMotivo = await s.confirmar(declarada, corto);
    expect(error(sinMotivo)).toEqual([400, 'DATO_OBLIGATORIO']);
    expect(sinMotivo.body.error.field).toBe('motivo_diferencia');
    expect(sinMotivo.body.message).toContain('Faltan Bs 10.00');
    const varias = {
      id: declarada.id,
      version_fila: declarada.version_fila,
      efectivo_recibido: '95.00',
      qr_recibido: '0',
    };
    expect((await s.conta('declaraciones/confirmar', { declaraciones: [varias] })).body.error).toMatchObject({
      ...{ code: 'DATO_OBLIGATORIO', field: 'motivo_diferencia', index: 0 },
    });
    const motivo_diferencia = 'Entregó un billete menos';
    const hecha = (await s.confirmar(declarada, { ...corto, motivo_diferencia })).body.data;
    expect(hecha).toMatchObject({ estado: 'CONFIRMADA', motivo_diferencia });
    const { eventos } = await s.leer(`declaraciones/${declarada.id}/historial`);
    expect(eventos.at(-1)).toMatchObject({ tipo: 'CONFIRMADA', motivo: motivo_diferencia });
    const devuelta = await s.contaOk(`declaraciones/${declarada.id}/devolver`, { motivo: 'Apareció el billete' });
    expect(devuelta.motivo_diferencia).toBeNull();
    const otra = (await s.confirmar(devuelta, { motivo_diferencia: 'No hacía falta' })).body.data;
    expect(otra.motivo_diferencia).toBeNull();
  });

  it('la base tampoco lo deja sin motivo, ni con un QR que no llegó', async () => {
    const { id } = await s.dictar([{ id: a, efectivo: '55.00', qr: '50.00', referencia_qr: 'QR-BASE' }]);
    const directo = (efectivo: number, qr: number) =>
      s.e.sql(
        `UPDATE contabilidad.declaracion_cobro SET estado = 'CONFIRMADA', efectivo_recibido = $2, qr_recibido = $3, contada_por = 1,
                confirmada_por = 1, confirmada_en = now(), fecha_contable = fecha WHERE id_declaracion = $1`,
        [id, efectivo, qr],
      );
    await expect(directo(50, 50)).rejects.toThrow(/escribe por qué/);
    await expect(directo(55, 0)).rejects.toThrow(/QR/);
  });
});

describe('El asiento de una clase', () => {
  it('con otro QR no hay asiento ni se confirma; con el bueno, al banco entra lo contado', async () => {
    const declarada = await s.dictar([{ id: a, efectivo: '55.00', qr: '50.00', referencia_qr: 'QR-1' }]);
    expect(linea(declarada, 'BANCO_QR').debe).toBe('50.00');
    const sinQr = await contar(declarada, '55', '0');
    expect(sinQr).toMatchObject({
      ...{ asiento_propuesto: null, qr_recibido: '0.00' },
      qr_no_coincide: { declarado: '50.00', recibido: '0.00' },
    });
    const asientos = () => s.e.sql(`SELECT COUNT(*)::int AS n FROM contabilidad.transaccion`);
    const antes = await asientos();
    expect(error(await s.confirmar(sinQr, { qr_recibido: '0' }))).toEqual([422, 'QR_NO_COINCIDE']);
    expect(await asientos()).toEqual(antes);
    const bien = await contar(sinQr, '55', '50');
    expect(bien.qr_no_coincide).toBeNull();
    const hecha = (await s.confirmar(bien)).body.data;
    const [{ banco }] = await s.e.sql(
      `SELECT SUM(m.debe)::text AS banco FROM contabilidad.transaccion_movimiento_cuenta m
        WHERE m.id_transaccion = $1 AND m.id_cuenta IN (SELECT id_cuenta FROM contabilidad.configuracion_cuenta_operativa WHERE codigo = 'CANAL_COBRO_QR')`,
      [hecha.id_asiento],
    );
    expect(banco).toBe('50.00');
  });

  it('confirmada, es el que quedó en los libros: el mismo que se propuso', async () => {
    await s.vender(a, { minutos: 60, precio: '50.00', efectivo: '50.00' });
    await s.darSaldo(b, 10);
    const declarada = await s.dictar([
      { id: a, minutos_paquete: 60, efectivo: '35.00' },
      { id: b, qr: '50.00', referencia_qr: 'QR-2', saldo_a_favor: '10.00', debe: '45.00' },
    ]);
    const contada = await contar(declarada, '30', '50');
    expect(contada.asiento_propuesto).toMatchObject({ definitivo: false, contado: true });
    const hecha = (await s.confirmar(contada, { efectivo_recibido: '30' })).body.data;
    const solo = ({ lineas }: Fila) => lineas.map(({ concepto, debe, haber }: Fila) => [concepto, debe, haber]);
    expect(hecha.asiento_propuesto).toMatchObject({ definitivo: true, fecha: LUNES });
    expect(solo(hecha.asiento_propuesto)).toEqual(solo(contada.asiento_propuesto));
    expect(hecha.asiento_propuesto.total).toBe(contada.asiento_propuesto.total);
    expect(linea(hecha, 'CXC_ALUMNO').cuenta.codigo).toBe(`1.1.02.01.E${b}`);
    const { declaraciones } = await s.leer('declaraciones?estado=CONFIRMADA');
    expect(declaraciones[0].asiento_propuesto).toEqual(hecha.asiento_propuesto);
  });
});

it('lo que espera va de lo más antiguo a lo más nuevo; lo confirmado, al revés', async () => {
  const una = await s.dictar([{ id: a, efectivo: '105.00' }]);
  const dos = await s.dictar([{ id: a, efectivo: '105.00' }], TARDE);
  const tres = await s.dictar([{ id: a, efectivo: '105.00' }], { fecha: '2027-03-02' });
  const orden = async (estado: string) =>
    (await s.leer(`declaraciones?estado=${estado}`)).declaraciones.map(({ id }: Fila) => id);
  expect(await orden('POR_CONFIRMAR')).toEqual([una.id, dos.id, tres.id]);
  for (const declaracion of [una, dos, tres]) await s.confirmar(declaracion);
  expect(await orden('CONFIRMADA')).toEqual([tres.id, dos.id, una.id]);
  expect((await s.leer('declaraciones?estado=CONFIRMADA&limit=1')).declaraciones[0].id).toBe(tres.id);
});

it('el estado de cuenta dice qué documento es cada renglón, para abrirlo o anularlo', async () => {
  const declarada = await s.dictar([{ id: a, debe: '105.00' }]);
  await s.confirmar(declarada);
  const recibo = await s.contaOk(`deudas/${a}/cobros`, { efectivo: '125.00', queda_a_favor: '20.00' });
  const devolucion = await s.contaOk(`deudas/${a}/devoluciones`, {
    importe: '5.00',
    motivo: 'Lo pidió',
    fuera_de_caja: 'Lo entregó dirección',
  });
  await s.contaOk(`devoluciones/${devolucion.id}/anular`, { motivo: 'No se entregó' });
  await s.darSaldo(a, 1);
  const cuenta = await s.leer(`deudas/${a}`);
  const de = (tipo: string) => cuenta.movimientos.filter(({ origen }: Fila) => origen.tipo === tipo);
  expect(de('DECLARACION')).toMatchObject([{ origen: { id: declarada.id }, anulado: false }]);
  expect(de('RECIBO')).toMatchObject([{ origen: { id: recibo.id } }, { origen: { id: recibo.id } }]);
  // El que se anuló y su inverso llevan al mismo documento.
  expect(de('DEVOLUCION')).toMatchObject([
    { origen: { id: devolucion.id }, anulacion: false, anulado: true },
    { origen: { id: devolucion.id }, anulacion: true, anulado: false },
  ]);
  expect(de('ASIENTO')).toHaveLength(1);
  expect(cuenta.saldo_a_favor_origen[0].origen).toEqual({ tipo: 'RECIBO', id: recibo.id });
  expect((await s.leer(`recibos/${de('RECIBO')[0].origen.id}`)).numero).toBe(recibo.numero);
});

it('el pago al tutor dice a qué hora se registró, aunque lleve otra fecha', async () => {
  await s.confirmar(await s.dictar([{ id: a, efectivo: '105.00' }]));
  await s.reloj('2027-03-05T16:45:30');
  const periodo = { id_tutor: s.tutorAna, desde: LUNES, hasta: LUNES };
  const borrador = await s.contaOk('liquidaciones', periodo);
  const aprobada = await s.contaOk(`liquidaciones/${borrador.id}/aprobar`, { version_fila: borrador.version_fila });
  const pago = {
    version_fila: aprobada.version_fila,
    medio: 'EFECTIVO',
    descuento_faltantes: '0',
    fecha: '2027-03-04',
  };
  const pagada = await s.contaOk(`liquidaciones/${borrador.id}/pagar`, pago);
  expect(pagada.historial.at(-1)).toMatchObject({
    paso: 'PAGADA',
    momento: '2027-03-05T20:45:30Z',
    fecha: '2027-03-04',
  });
  expect(pagada.fecha_pago).toBe('2027-03-04');
});

it('todos los importes salen con dos decimales, también los que están en cero', async () => {
  const declarada = await s.dictar([{ id: a, debe: '105.00' }]);
  await s.dictar([{ id: b, efectivo: '105.00' }], TARDE);
  await s.confirmar(declarada);
  const paquete = await s.soloVender(b);
  const recibo = await s.contaOk(`deudas/${a}/cobros`, { efectivo: '5' });
  await s.e.llamar('post', 'contabilidad/liquidaciones', {}, { usuario: s.contador, clave: clave() });
  for (const ruta of [
    ...[
      'deudas',
      `deudas/${a}`,
      `deudas/${b}`,
      `recibos/${recibo.id}`,
      'cobranza',
      'cuadre',
      'rebajas',
      'liquidaciones',
    ],
    ...['rendicion', `rendicion/${s.tutorAna}`, 'paquetes', `paquetes/${paquete.id}`, 'pagos-qr'],
    ...['declaraciones?estado=POR_CONFIRMAR,CONFIRMADA', `declaraciones/${declarada.id}/historial`],
  ]) {
    expect([ruta, sinDecimales(await s.leer(ruta))]).toEqual([ruta, []]);
  }
});
