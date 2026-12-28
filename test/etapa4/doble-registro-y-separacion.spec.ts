import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { LUNES } from '../etapa3/agenda';
import { Cobros, crearCobros, error } from './cobros';

jest.setTimeout(240000);

let s: Cobros;
let a: string;
let b: string;
beforeEach(async () => {
  s = await crearCobros('doble_registro_cobros');
  [a, b] = s.alumnos;
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});
const cuantos = async (tabla: string) =>
  (await s.e.sql(`SELECT COUNT(*)::int AS n FROM contabilidad.${tabla}`))[0].n as number;
const SEPARACION = [403, 'SEPARACION_DE_FUNCIONES'];

describe('El mismo documento enviado dos veces a la vez, con dos claves', () => {
  const paquete = (datos: Fila = {}) => ({
    ...{ id_estudiante: a, minutos: 600, precio: '500.00', efectivo: '500.00' },
    ...datos,
  });
  const YA = [409, 'YA_EXISTE'];

  it('de seis ventas iguales queda una; la otra de verdad se confirma aparte', async () => {
    const envios = await Promise.all(
      [s.contador, s.contador2, s.administracion, s.contador, s.contador2, s.administracion].map((quien) =>
        s.conta('paquetes', paquete(), quien),
      ),
    );
    expect(envios.filter(({ status }) => status === 201)).toHaveLength(1);
    const repetidos = envios.filter(({ status }) => status !== 201);
    expect(repetidos.map(error)).toEqual(repetidos.map(() => YA));
    expect(repetidos[0].body.error.field).toBe('es_otra');
    expect(await cuantos('paquete_alumno')).toBe(1);
    expect((await s.conta('paquetes', paquete({ es_otra: true }))).status).toBe(201);
    expect((await s.conta('paquetes', paquete({ es_otra: 'si' }))).status).toBe(400);
  });

  it('otro alumno, otras horas, una anulada o una de hace rato no son la misma venta', async () => {
    const primera = await s.contaOk('paquetes', paquete());
    for (const otra of [{ id_estudiante: b }, { minutos: 540 }, { precio: '400.00', efectivo: '400.00' }]) {
      expect((await s.conta('paquetes', paquete(otra))).status).toBe(201);
    }
    expect(error(await s.conta('paquetes', paquete()))).toEqual(YA);
    await s.contaOk(`paquetes/${primera.id}/retirar`, { motivo: 'Se equivocó' });
    const segunda = await s.contaOk('paquetes', paquete());
    await s.e.sql(`ALTER TABLE contabilidad.paquete_alumno DISABLE TRIGGER USER`);
    await s.e.sql(
      `UPDATE contabilidad.paquete_alumno SET fecha_registro = now() - interval '6 minutes' WHERE id_paquete_alumno = $1`,
      [segunda.id],
    );
    await s.e.sql(`ALTER TABLE contabilidad.paquete_alumno ENABLE TRIGGER USER`);
    expect((await s.conta('paquetes', paquete())).status).toBe(201);
  });

  it('un cobro parcial y una devolución tampoco se duplican', async () => {
    await s.confirmar(await s.dictar([{ id: a, debe: '105.00' }]));
    const cobrar = (datos: Fila = {}) => s.conta(`deudas/${a}/cobros`, { efectivo: '20.00', ...datos });
    const cobros = await Promise.all([cobrar(), cobrar(), cobrar()]);
    expect(cobros.map(({ status }) => status).sort()).toEqual([201, 409, 409]);
    expect((await s.leer(`deudas/${a}`)).saldo).toBe('85.00');
    expect((await cobrar({ es_otra: true })).status).toBe(201);
    const recibo = cobros.find(({ status }) => status === 201)?.body.data;
    await s.contaOk(`recibos/${recibo.id}/anular`, { motivo: 'Se equivocó' });
    await s.darSaldo(b, 60);
    const devolver = (datos: Fila = {}) =>
      s.conta(`deudas/${b}/devoluciones`, {
        importe: '20.00',
        motivo: 'Lo pidió',
        fuera_de_caja: 'Lo entregó dirección',
        ...datos,
      });
    const devoluciones = await Promise.all([devolver(), devolver()]);
    expect(devoluciones.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect((await devolver({ es_otra: true })).status).toBe(201);
  });
});

it('quien trabaja en el centro y también es alumno no toca su propio dinero', async () => {
  await crearUsuario(s.e, ['CONTADOR', 'ADMINISTRACION'], { idPersona: Number(a) });
  const yo = Number(a);
  const declarada = await s.dictar([{ id: a, efectivo: '55.00', debe: '50.00' }]);
  expect((await s.leer(`declaraciones/${declarada.id}`, yo)).acciones).toEqual([]);
  expect(error(await s.confirmar(declarada, {}, yo))).toEqual(SEPARACION);
  await s.confirmar(declarada);
  expect(error(await s.conta(`declaraciones/${declarada.id}/devolver`, { motivo: 'Mejor no' }, yo))).toEqual(
    SEPARACION,
  );
  expect(error(await s.conta(`deudas/${a}/cobros`, { efectivo: '50.00' }, yo))).toEqual(SEPARACION);
  const recibo = await s.contaOk(`deudas/${a}/cobros`, { efectivo: '80.00', queda_a_favor: '30.00' });
  expect(error(await s.conta(`recibos/${recibo.id}/anular`, { motivo: 'Mejor no' }, yo))).toEqual(SEPARACION);
  // Tampoco por el libro diario.
  expect(error(await s.conta(`transaccion/${recibo.id_asiento}/revert`, { motivo: 'Mejor no' }, yo))).toEqual(
    SEPARACION,
  );
  const devolucion = await s.contaOk(`deudas/${a}/devoluciones`, {
    importe: '5.00',
    motivo: 'Lo pidió',
    fuera_de_caja: 'Lo entregó dirección',
  });
  expect(error(await s.conta(`devoluciones/${devolucion.id}/anular`, { motivo: 'Mejor no' }, yo))).toEqual(SEPARACION);
  const paquete = await s.soloVender(a, { vence: '2027-12-31' });
  expect((await s.leer(`paquetes/${paquete.id}`, yo)).acciones).toEqual(['RETIRAR']);
  expect(error(await s.confirmarPaquete(paquete, {}, yo))).toEqual(SEPARACION);
  await s.confirmarPaquete(paquete);
  const prorroga = { vence: '2028-12-31', motivo: 'Para mí' };
  expect(error(await s.conta(`paquetes/${paquete.id}/prorrogar`, prorroga, yo))).toEqual(SEPARACION);
  expect(error(await s.conta(`paquetes/${paquete.id}/anular`, { motivo: 'Mejor no' }, yo))).toEqual(SEPARACION);

  const cita = await s.crear({ hora_inicio: '18:00', hora_fin: '19:30' });
  const rebajar = (total: string, usuario: number) =>
    s.e.llamar(
      'put',
      `agenda/citas/${cita.id_cita}/descuentos`,
      { version: 1, id_estudiante: a, total_acordado: total, motivo_rebaja: 'HERMANOS' },
      { usuario },
    );
  expect(error(await rebajar('100.00', yo))).toEqual(SEPARACION);
  expect((await rebajar('20.00', s.coordinacion)).status).toBe(200);
  const resolver = { version: 2, id_estudiante: a, aprobar: true };
  expect(
    error(
      await s.e.llamar('post', `agenda/citas/${cita.id_cita}/rebajas/resolver`, resolver, {
        usuario: yo,
        clave: 'resolver-la-mia',
      }),
    ),
  ).toEqual(SEPARACION);
});

it('la liquidación recuerda cada pago y cada anulación: quién, cuándo y con qué fecha', async () => {
  await s.confirmar(await s.dictar([{ id: a, efectivo: '105.00' }]));
  const periodo = { id_tutor: s.tutorAna, desde: LUNES, hasta: LUNES };
  await s.e.sql(`UPDATE persona.persona SET nombres = 'Otra' WHERE id_persona = $1`, [s.contador2]);
  const borrador = await s.contaOk('liquidaciones', periodo);
  const { id } = borrador;
  const pasos = async () => (await s.leer(`liquidaciones/${id}`)).historial.map(({ paso }: Fila) => paso);
  const aprobada = await s.contaOk(`liquidaciones/${id}/aprobar`, { version_fila: borrador.version_fila });
  const pagar = (version_fila: number) =>
    s.contaOk(`liquidaciones/${id}/pagar`, { version_fila, medio: 'EFECTIVO', descuento_faltantes: '0' });
  await pagar(aprobada.version_fila);
  const sinPago = await s.contaOk(`liquidaciones/${id}/anular`, { motivo: 'No se entregó' }, s.contador2);
  expect(sinPago.estado).toBe('APROBADO');
  expect(sinPago.historial.map(({ paso }: Fila) => paso)).toEqual(['PREPARADA', 'APROBADA', 'PAGADA', 'ANULADA']);
  const [, , pago, anulacion] = sinPago.historial;
  expect(anulacion.por).not.toBe(pago.por);
  expect(anulacion.momento).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  expect(anulacion.fecha).toBe(LUNES);
  await pagar(sinPago.version_fila);
  await s.contaOk(`liquidaciones/${id}/anular`, { motivo: 'Tampoco' });
  await s.contaOk(`liquidaciones/${id}/anular`, { motivo: 'Se rehace' });
  expect(await pasos()).toEqual(['PREPARADA', 'APROBADA', 'PAGADA', 'ANULADA', 'PAGADA', 'ANULADA', 'ANULADA']);
  const otro = await s.contaOk('liquidaciones', periodo);
  const descartado = await s.contaOk(`liquidaciones/${otro.id}/anular`, { motivo: 'Se rehace' }, s.contador2);
  expect(descartado.historial).toMatchObject([
    { paso: 'PREPARADA' },
    { paso: 'ANULADA', por: anulacion.por, fecha: LUNES },
  ]);
});

it.each([
  [48, '48 min'],
  [90, '1 h 30 min'],
  [600, '10 h'],
])('un paquete a medida de %i minutos se llama «Paquete de %s»', async (minutos, texto) => {
  expect((await s.soloVender(a, { minutos })).nombre).toBe(`Paquete de ${texto}`);
});

it('lo que no se puede deshacer dice qué documento anular primero', async () => {
  const declarada = await s.dictar([{ id: a, debe: '105.00' }]);
  await s.confirmar(declarada);
  const recibo = await s.contaOk(`deudas/${a}/cobros`, { efectivo: '120.00', queda_a_favor: '15.00' });
  const clase = await s.conta(`declaraciones/${declarada.id}/devolver`, { motivo: 'Se equivocó' });
  expect(clase.body.message).toBe(
    `Sobre este saldo ya se registró un cobro de Bs 105.00 en el recibo ${recibo.numero}. Anula primero ese documento.`,
  );
  const devolucion = await s.contaOk(`deudas/${a}/devoluciones`, {
    importe: '15.00',
    motivo: 'Lo pidió',
    fuera_de_caja: 'Lo entregó dirección',
  });
  const pago = await s.conta(`recibos/${recibo.id}/anular`, { motivo: 'Se equivocó' });
  expect(pago.body.message).toContain(`en la devolución ${devolucion.numero}. Anula primero`);
});
