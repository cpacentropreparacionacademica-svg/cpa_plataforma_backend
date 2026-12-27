import { stockDe } from '../etapa1/datos';
import type { Fila } from '../etapa1/entorno';
import { CobroAsientoService, CobroCompleto } from '../../src/modules/cobros/caja/cobro-asiento.service';
import { clave, LUNES } from '../etapa3/agenda';
import { cerrarMes, error } from '../etapa4/cobros';
import { abrirVentanilla, HORAS, Ventanilla } from '../cobro-unico/ventanilla';
import { ANTERIOR, GENERAL, ingresos, OTRO } from './cobranza';

jest.setTimeout(240000);

let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('quedar_debiendo');
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});

const partidas = () =>
  s.e.sql(
    `SELECT k.concepto, p.importe::text, p.saldo::text, k.desde::text FROM contabilidad.partida_abierta p JOIN contabilidad.v_deuda_de_cobro k USING (id_partida)
      WHERE p.id_estudiante = $1 ORDER BY p.id_movimiento`,
    [s.a],
  );
const deudaDe = async (id: string) =>
  (await s.leer('deudas')).alumnos.find((una: Fila) => una.id === id) as Fila | undefined;

describe('Qué puede quedar debiendo', () => {
  it('productos, paquetes y cargos, cada uno como su propia deuda; nunca una deuda, una clase ni un anticipo', async () => {
    const deuda = await s.deber(s.a, HORAS[0]);
    const cita = await s.crear({ fecha: '2027-03-09' });
    const [paquete, bien] = [await s.paquete(), await s.producto()];
    const fijos = [
      { tipo: 'DEUDA', id_partida: deuda.id_partida, importe: '105.00' },
      { tipo: 'CLASE', id_cita: cita.id_cita, importe: '10.00' },
      { tipo: 'ANTICIPO', importe: '5.00' },
    ];
    for (const renglon of fijos) {
      const { status, body } = await s.cobrar({ id_estudiante: s.a, renglones: [renglon], debe: renglon.importe });
      expect([renglon.tipo, status, body.error.code, body.error.field]).toEqual([
        ...[renglon.tipo, 422, 'REGLA_NO_CUMPLIDA', 'debe'],
      ]);
    }
    const producto = { tipo: 'PRODUCTO', id_bien: bien, cantidad: '2', precio: '45.00' };
    // Sin la clase: las horas del paquete que se vende aquí ya la cubren.
    const todo = [fijos[0], fijos[2], { tipo: 'PAQUETE', id_paquete: paquete }, producto, OTRO, ANTERIOR];
    const cuerpo = { id_estudiante: s.a, renglones: todo, efectivo: '160.00', debe: '860.00' };
    const previa = await s.previa(cuerpo, s.contador2);
    expect(previa.body.data.renglones.map(({ debe }: Fila) => debe ?? null)).toEqual([
      ...[null, null, '500.00', '40.00', '20.00', '300.00'],
    ]);
    const cobro = await s.cobrarOk(cuerpo, s.contador2);
    expect(cobro).toMatchObject({ solo_deuda: false, pago: { efectivo: '160.00', debe: '860.00' } });
    expect(cobro.renglones[4]).toMatchObject({ clase: 'OTRO', concepto: 'Fotocopias', debe: '20.00' });
    const visto = (await s.leer(`cobros/${cobro.id}`)).asiento;
    expect((await s.revisar(cobro.id)).status).toBe(200);
    expect(await partidas()).toMatchObject([
      { saldo: '500.00' },
      { importe: '40.00', saldo: '40.00', desde: LUNES },
      { concepto: 'Fotocopias', saldo: '20.00' },
      { concepto: 'Clases de diciembre', saldo: '300.00' },
    ]);
    // Lo que se vio antes del check es lo que quedó en los libros.
    const real = (await s.leer(`cobros/${cobro.id}`)).asiento;
    const lineas = ({ lineas: todas }: Fila) => todas.map(({ concepto, debe, haber }: Fila) => [concepto, debe, haber]);
    expect(lineas(real)).toEqual(lineas(visto));
    expect(lineas(real)).toEqual(
      expect.arrayContaining([
        ['OTRO_INGRESO', '0.00', '20.00'],
        ['SALDO_ANTERIOR', '0.00', '300.00'],
      ]),
    );
  });

  it('se admite sin que entre dinero: comprobante de deuda, sin caja y con el check de siempre', async () => {
    const bien = await s.producto();
    const cuerpo = {
      ...{ id_estudiante: s.a, renglones: [{ tipo: 'PRODUCTO', id_bien: bien, cantidad: '2', precio: '50.00' }] },
      debe: '100.00',
    };
    const llave = clave();
    const [uno, dos] = await Promise.all([s.cobrar(cuerpo, s.cajero, llave), s.cobrar(cuerpo, s.cajero, llave)]);
    expect([uno.status, dos.status]).toEqual([201, 201]);
    expect(uno.body.data.id).toBe(dos.body.data.id);
    const cobro = uno.body.data;
    expect(cobro).toMatchObject({ solo_deuda: true, estado: 'POR_REVISAR' });
    expect(await s.enCaja()).toEqual({ efectivo: '0.00', qr: '0.00' });
    // Se ve como por revisar, no está en los libros y no hay nada que castigar.
    expect(await deudaDe(s.a)).toMatchObject({
      saldo: '0.00',
      debe: '0.00',
      debe_por_revisar: '100.00',
      llamar: false,
    });
    expect(await s.leer(`deudas/${s.a}`)).toMatchObject({
      ...{
        pendientes: [],
        debe_por_revisar: '100.00',
        deudas_por_revisar: [{ documento: cobro.numero, debe: '100.00' }],
      },
    });
    expect(await s.verCaja(`cobrar/alumnos/${s.a}`)).toMatchObject({ debe: '0.00', debe_por_revisar: '100.00' });
    expect((await s.revisar(cobro.id)).status).toBe(200);
    expect(await deudaDe(s.a)).toMatchObject({ saldo: '100.00', debe: '100.00', debe_por_revisar: '0.00' });
    expect(await stockDe(s.e, Number(bien))).toBe(8);
    expect(await ingresos(s)).toBe('100.00');
    // Sin alumno nadie queda debiendo.
    const { status, body } = await s.cobrar({ ...cuerpo, id_estudiante: null });
    expect([status, body.error.field]).toEqual([422, 'debe']);
  });

  it('no se da vuelto mientras un producto o un cargo queda debiendo', async () => {
    const bien = await s.producto();
    for (const renglon of [{ tipo: 'PRODUCTO', id_bien: bien, cantidad: '1', precio: '20.00' }, OTRO]) {
      const mal = await s.cobrar(
        { id_estudiante: s.a, renglones: [renglon], efectivo: '15.00', debe: '10.00' },
        s.contador2,
      );
      expect([mal.status, mal.body.error]).toMatchObject([422, { code: 'PAGO_NO_CUADRA', field: 'debe' }]);
    }
  });

  it('un cargo lo crea quien puede; el cajero deja debiendo lo que vende', async () => {
    const cuerpo = { id_estudiante: s.a, renglones: [OTRO], debe: '20.00' };
    for (const intento of [s.previa(cuerpo), s.cobrar(cuerpo)]) {
      expect(error(await intento)).toEqual([403, 'SIN_PERMISO']);
    }
    const bien = await s.producto();
    const vendido = { tipo: 'PRODUCTO', id_bien: bien, cantidad: '1', precio: '45.00' };
    const propio = await s.cobrarOk({ id_estudiante: s.a, renglones: [vendido], efectivo: '45.00' });
    const corregir = await s.caja(`cobros/${propio.id}/corregir`, {
      ...{ version_fila: propio.version_fila, renglones: [vendido, OTRO], efectivo: '45.00', debe: '20.00' },
    });
    expect(error(corregir)).toEqual([403, 'SIN_PERMISO']);
    expect((await s.previa(cuerpo, s.direccion)).status).toBe(200);
    const malos: Array<[Fila, string]> = [
      [{ clase: undefined }, 'clase'],
      [{ clase: 'NADA' }, 'clase'],
      [{ concepto: undefined }, 'concepto'],
      [{ concepto: ' a ' }, 'concepto'],
      [{ importe: undefined }, 'importe'],
      [{ fecha_origen: '2027-03-02' }, 'fecha_origen'],
      [{ fecha_origen: '1999-01-01' }, 'fecha_origen'],
      [{ id_bien: bien }, 'id_bien'],
    ];
    for (const [datos, campo] of malos) {
      const { status, body } = await s.cobrar({ ...cuerpo, renglones: [{ ...OTRO, ...datos }] }, s.contador);
      expect([datos, [400, 422].includes(status), String(body.error?.field).split('.').at(-1)]).toEqual([
        datos,
        true,
        campo,
      ]);
    }
    const sinAlumno = await s.cobrar({ renglones: [OTRO], efectivo: '20.00' }, s.contador);
    expect(sinAlumno.status).toBe(422);
  });
});

describe('Una deuda de antes del sistema', () => {
  it('no es un ingreso, sale de la cuenta general y se cuenta desde que se debe', async () => {
    const antes = (await s.leer('deudas')).libros;
    const cuerpo = { id_estudiante: s.a, renglones: [{ ...ANTERIOR, fecha_origen: '2026-12-01' }], debe: '300.00' };
    const cobro = await s.cobrarOk(cuerpo, s.direccion);
    expect((await s.revisar(cobro.id)).status).toBe(200);
    expect([await ingresos(s), await s.saldo(GENERAL), await s.saldo(`1.1.02.01.E${s.a}`)]).toEqual([
      ...['0.00', '-300.00', '300.00'],
    ]);
    const { libros, totales, alumnos } = await s.leer('deudas');
    // El total por cobrar no cambia: pasa de nadie a un alumno.
    expect(libros).toMatchObject({
      de_alumnos: '300.00',
      sin_alumno: (Number(antes.sin_alumno) - 300).toFixed(2),
      total: antes.total,
      cuadra: true,
    });
    expect(totales).toMatchObject({ mas_de_90: '0.00', de_61_a_90: '300.00', debe: '300.00', por_llamar: 1 });
    expect(alumnos).toMatchObject([{ id: s.a, desde: '2026-12-01', dias: 90, llamar: true }]);
    expect((await s.leer(`deudas/${s.a}`)).pendientes).toMatchObject([
      { documento: cobro.numero, concepto: 'Clases de diciembre', fecha: '2026-12-01', dias: 90, saldo: '300.00' },
    ]);
    const { pendientes } = await s.verCaja(`cobrar/alumnos/${s.a}`);
    expect(pendientes).toMatchObject([{ fecha: '2026-12-01', concepto: 'Clases de diciembre', saldo: '300.00' }]);
    const pago = await s.cobrarOk({
      ...{
        id_estudiante: s.a,
        renglones: [{ tipo: 'DEUDA', id_partida: pendientes[0].id_partida, importe: '100.00' }],
      },
      efectivo: '100.00',
    });
    expect((await s.revisar(pago.id)).status).toBe(200);
    expect(await ingresos(s)).toBe('0.00');
    expect((await s.leer('deudas')).libros).toMatchObject({ de_alumnos: '200.00', cuadra: true });

    // Ya pagada en parte: primero se anula ese pago, y todo queda como estaba.
    const anular = (id: string) => s.conta(`cobros/${id}/anular`, { motivo: 'No era suya' });
    expect((await anular(cobro.id)).status).toBe(409);
    expect((await anular(pago.id)).status).toBe(200);
    expect((await anular(cobro.id)).status).toBe(200);
    expect([await s.saldo(GENERAL), await s.saldo(`1.1.02.01.E${s.a}`)]).toEqual(['0.00', '0.00']);
    expect(await s.leer('deudas')).toMatchObject({ total: 0, libros: antes });
  });

  it('aunque su mes esté cerrado, se registra con la fecha de hoy y no toca ese mes', async () => {
    await cerrarMes(s, '2027-02-01');
    const cuerpo = { id_estudiante: s.a, renglones: [{ ...ANTERIOR, fecha_origen: '2027-02-10' }], debe: '300.00' };
    expect((await s.revisar((await s.cobrarOk(cuerpo, s.contador2)).id)).status).toBe(200);
    const [{ fecha }] = await s.e.sql(`SELECT fecha::text FROM contabilidad.partida_abierta`);
    expect(fecha).toBe(LUNES);
  });

  it('sus cuentas se eligen, pero un ingreso o la cuenta de una persona no sirven', async () => {
    const cambiar = (llave: string, cuenta: string) =>
      s.e.sql(
        `UPDATE contabilidad.configuracion_cuenta_operativa SET id_cuenta = (SELECT id_cuenta FROM contabilidad.cuenta WHERE codigo = $2) WHERE codigo = $1`,
        [llave, cuenta],
      );
    await s.deber(s.a, HORAS[0]);
    await expect(cambiar('SALDO_ANTERIOR_CXC', '4.2.02.001')).rejects.toThrow();
    await expect(cambiar('SALDO_ANTERIOR_CXC', `1.1.02.01.E${s.a}`)).rejects.toThrow();
    await expect(cambiar('INGRESO_OTROS_COBROS', GENERAL)).rejects.toThrow();
    const porConfirmar = await s.e.sql(
      `SELECT codigo FROM contabilidad.configuracion_cuenta_operativa WHERE por_confirmar AND codigo IN ('SALDO_ANTERIOR_CXC', 'INGRESO_OTROS_COBROS')`,
    );
    expect(porConfirmar).toHaveLength(2);
  });
});

it('corregir y anular antes del check quitan la deuda; observada sigue por revisar', async () => {
  const cuerpo = { id_estudiante: s.a, renglones: [OTRO, ANTERIOR], debe: '320.00' };
  const cobro = await s.cobrarOk(cuerpo, s.contador2);
  const version = async () => (await s.verCaja(`cobros/${cobro.id}`, s.contador2)).version_fila;
  const observar = await s.conta(`cobros/${cobro.id}/observar`, { motivo: 'Es menos', version_fila: await version() });
  expect(observar.status).toBe(200);
  expect(await deudaDe(s.a)).toMatchObject({ debe_por_revisar: '320.00' });
  const renglones = [OTRO, { ...ANTERIOR, importe: '100.00' }];
  const nuevo = { version_fila: await version(), renglones, efectivo: '30.00', debe: '90.00' };
  const corregido = await s.caja(`cobros/${cobro.id}/corregir`, nuevo, s.contador2);
  // Lo de antes sigue debiéndose primero.
  expect(corregido.body.data).toMatchObject({ solo_deuda: false, renglones: [{ debe: '0.00' }, { debe: '90.00' }] });
  expect(await deudaDe(s.a)).toMatchObject({ debe_por_revisar: '90.00' });
  const anular = { motivo: 'Se arrepintió', version_fila: await version() };
  expect((await s.caja(`cobros/${cobro.id}/anular`, anular, s.contador2)).status).toBe(200);
  expect(await deudaDe(s.a)).toBeUndefined();
  expect(await s.enCaja(s.contador2)).toEqual({ efectivo: '0.00', qr: '0.00' });
});

describe('El check deja en los libros lo mismo que el cobro dice que se debe', () => {
  it('la versión anterior del servidor no puede dar el check a un cargo: no se guarda nada y la deuda sigue', async () => {
    const cobros = [];
    for (const renglones of [[OTRO], [{ tipo: 'ANTICIPO', importe: '50.00' }, ANTERIOR]]) {
      const debe = renglones.at(-1)?.importe;
      const efectivo = renglones.length > 1 ? '50.00' : undefined;
      cobros.push(await s.cobrarOk({ id_estudiante: s.a, renglones, debe, efectivo }, s.contador2));
    }
    const asientos = () => s.e.sql(`SELECT COUNT(*)::int AS n FROM contabilidad.transaccion`);
    const antes = await asientos();
    // Aquella no conoce los cargos: el asiento le sale sin ellos y, aun así, cuadra.
    const servicio = s.e.app.get(CobroAsientoService);
    const crear = servicio.crear.bind(servicio);
    const anterior = jest
      .spyOn(servicio, 'crear')
      .mockImplementation((manager, cobro: CobroCompleto, datos) =>
        crear(manager, { ...cobro, renglones: cobro.renglones.filter(({ tipo }) => tipo !== 'CARGO') }, datos),
      );
    try {
      for (const { id } of cobros) {
        const { status, body } = await s.revisar(id);
        expect([status, body.error?.code]).toEqual([409, 'DEUDA_SIN_ASENTAR']);
        expect(await s.leer(`cobros/${id}`)).toMatchObject({ estado: 'POR_REVISAR', numero_asiento: null });
      }
    } finally {
      anterior.mockRestore();
    }
    expect(await asientos()).toEqual(antes);
    expect(await deudaDe(s.a)).toMatchObject({ debe: '0.00', debe_por_revisar: '320.00' });
    // Con la versión al día, el mismo cobro entra bien.
    for (const { id } of cobros) expect((await s.revisar(id)).status).toBe(200);
    expect(await deudaDe(s.a)).toMatchObject({ debe: '320.00', debe_por_revisar: '0.00' });
  });

  it('no estorba a ningún otro cobro: rebaja, saldo a favor, castigada, paquete, producto y sin deuda', async () => {
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    const otra = await s.deber(s.a, HORAS[1]);
    const castigo = await s.contaOk('castigos', {
      ...{ id_estudiante: s.a, partidas: [{ id_partida: otra.id_partida, importe: '105.00' }], motivo: 'No paga' },
    });
    await s.contaOk(`castigos/${castigo.id}/aprobar`, {}, s.direccion);
    const [bien, id_paquete] = [await s.producto(), await s.paquete()];
    const producto = { tipo: 'PRODUCTO', id_bien: bien, cantidad: '1', precio: '45.00' };
    const rebaja = { importe: '5.00', motivo: 'Hermanos' };
    const casos: Array<[string, Fila]> = [
      ['anticipo', { renglones: [{ tipo: 'ANTICIPO', importe: '200.00' }], efectivo: '200.00' }],
      ['rebaja', { renglones: [{ tipo: 'DEUDA', id_partida, importe: '30.00', rebaja }], efectivo: '30.00' }],
      ['saldo a favor', { renglones: [{ tipo: 'DEUDA', id_partida, importe: '20.00' }], saldo_a_favor: '20.00' }],
      [
        'castigada',
        { renglones: [{ tipo: 'CASTIGADA', id_castigo: castigo.id, importe: '15.00' }], efectivo: '15.00' },
      ],
      ['producto', { renglones: [producto], efectivo: '45.00' }],
      ['producto debiendo', { renglones: [producto], efectivo: '5.00', debe: '40.00' }],
      ['paquete debiendo', { renglones: [{ tipo: 'PAQUETE', id_paquete }], efectivo: '100.00', debe: '400.00' }],
      ['cargo pagado', { renglones: [OTRO], efectivo: '20.00' }],
      [
        'todo junto, con saldo a favor y deuda nueva',
        {
          renglones: [{ tipo: 'DEUDA', id_partida, importe: '10.00', rebaja }, producto, ANTERIOR],
          ...{ efectivo: '5.00', saldo_a_favor: '30.00', debe: '320.00' },
        },
      ],
    ];
    for (const [caso, cuerpo] of casos) {
      const cobro = await s.cobrarOk({ id_estudiante: s.a, es_otra: true, ...cuerpo }, s.contador2);
      const { status, body } = await s.revisar(cobro.id);
      expect([caso, status, body.error?.message]).toEqual([caso, 200, undefined]);
    }
    // Uno a nombre de nadie.
    const suelto = await s.cobrarOk({ renglones: [producto], efectivo: '45.00', es_otra: true });
    expect((await s.revisar(suelto.id)).status).toBe(200);
    expect(await deudaDe(s.a)).toMatchObject({ debe: '795.00', debe_por_revisar: '0.00' });
  });
});
