import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave, LUNES } from '../etapa3/agenda';
import { Cobros, crearCobros, error } from './cobros';

jest.setTimeout(240000);

let s: Cobros;
let a: string;
beforeEach(async () => {
  s = await crearCobros('saldo_a_favor');
  [a] = s.alumnos;
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});
const cuenta = () => s.leer(`deudas/${a}`);
const TARDE = { inicio: '17:00', fin: '18:30' };

describe('Al cerrar la clase', () => {
  it('se avisa, no se aplica solo, y con un toque baja lo que falta cobrar', async () => {
    await s.darSaldo(a, 20);
    await s.reloj(`${LUNES}T15:00:00`);
    const cita = await s.crear({ alumnos: [a] });
    const vista = await s.e.ok('get', `tutor/citas/${cita.id_cita}`, undefined, { usuario: s.ana });
    expect(vista.alumnos[0]).toMatchObject({ saldo_a_favor_disponible: '20.00' });
    const sinUsar = await s.dictar([{ id: a, efectivo: '105.00' }], TARDE);
    expect(sinUsar.alumnos[0]).toMatchObject({ saldo_a_favor: '0.00', saldo_a_favor_disponible: '20.00' });
    expect(sinUsar.acciones).toContain('SALDO_A_FAVOR');
    await s.confirmar(sinUsar);
    expect((await cuenta()).saldo_a_favor).toEqual({ total: '20.00', reservado: '0.00', disponible: '20.00' });

    const usada = await s.dictar([{ id: a, efectivo: '85.00', saldo_a_favor: '20.00' }], { fecha: '2027-03-02' });
    expect((await cuenta()).saldo_a_favor).toEqual({ total: '20.00', reservado: '20.00', disponible: '0.00' });
    const [propuesta] = usada.asiento_propuesto.lineas.filter(
      ({ cuenta: una }: Fila) => una.codigo === `1.1.02.01.E${a}`,
    );
    expect(propuesta).toMatchObject({ debe: '20.00', haber: '0.00' });
    expect((await s.confirmar(usada)).status).toBe(200);
    // El ingreso es la clase entera; en caja solo entraron los 85.
    expect(await cuenta()).toMatchObject({ saldo: '0.00', saldo_a_favor: { total: '0.00' }, pendientes: [] });
    expect(await s.saldo('4.1.01.001')).toBe('210.00');
  });

  it('ni un centavo más de lo que hay, ni con dinero que llegó después de la clase', async () => {
    await s.darSaldo(a, 20);
    const pasa = await s.dictar([{ id: a, efectivo: '84.99', saldo_a_favor: '20.01' }], {
      soloCerrar: (cerrar) => cerrar(),
    });
    expect(error(pasa as never)).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
    expect((pasa as Fila).body.error).toMatchObject({ field: 'saldo_a_favor', index: 0 });
    const [, b] = s.alumnos;
    const { id, version_fila } = await s.dictar([{ id: b, debe: '105.00' }], {
      ...{ ...TARDE, tutor: 'beto', aula: s.aula2 },
    });
    await s.reloj('2027-03-03T09:00:00');
    await s.darSaldo(b, 50, '2027-03-03');
    const tarde = await s.conta(`declaraciones/${id}/saldo-a-favor`, { version_fila, id_estudiante: b, importe: '50' });
    expect(error(tarde)).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
  });

  it('dos clases a la vez no gastan el mismo saldo', async () => {
    await s.darSaldo(a, 100);
    const cerrar: Array<() => Promise<never>> = [];
    for (const [tutor, inicio, fin] of [
      ['ana', '10:00', '11:30'],
      ['beto', '11:30', '13:00'],
    ] as const) {
      await s.dictar([{ id: a, efectivo: '5.00', saldo_a_favor: '100.00' }], {
        ...{ tutor, inicio, fin, aula: tutor === 'ana' ? s.aula : s.aula2 },
        soloCerrar: async (accion) => cerrar.push(accion as () => Promise<never>),
      });
    }
    expect((await Promise.all(cerrar.map((accion) => accion()))).map(error).sort()).toEqual([
      [200, undefined],
      [422, 'SALDO_A_FAVOR_INSUFICIENTE'],
    ]);
  });
});

describe('En la bandeja', () => {
  const aplicar = (declaracion: Fila, importe: string, usuario = s.contador, llave = clave()) =>
    s.e.llamar(
      'post',
      `contabilidad/declaraciones/${declaracion.id}/saldo-a-favor`,
      { version_fila: declaracion.version_fila, id_estudiante: a, importe },
      { usuario, clave: llave },
    );

  it('pasa de deuda a saldo sin perder lo contado; repetirlo no lo aplica dos veces; se confirma y se deshace', async () => {
    await s.darSaldo(a, 30);
    const declarada = await s.dictar([{ id: a, efectivo: '65.00', debe: '40.00' }]);
    const contar = { version_fila: declarada.version_fila, efectivo_recibido: '65.00', qr_recibido: '0' };
    await s.e.ok('put', `contabilidad/declaraciones/${declarada.id}/recibido`, contar, { usuario: s.contador });
    const contada = await s.leer(`declaraciones/${declarada.id}`);
    expect(error(await aplicar(contada, '40.01'))).toEqual([422, 'PAGO_MAYOR_A_LA_DEUDA']);
    expect(error(await aplicar(contada, '30.01'))).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
    expect((await aplicar(contada, '30.00', s.administracion)).status).toBe(403);
    const llave = clave();
    const respuestas = await Promise.all([1, 2, 3].map(() => aplicar(contada, '30.00', s.contador, llave)));
    expect(respuestas.map(({ status }) => status)).toEqual([200, 200, 200]);
    const aplicada = respuestas[0].body.data;
    expect(aplicada).toMatchObject({
      ...{ version: 2, efectivo_recibido: '65.00' },
      alumnos: [{ saldo_a_favor: '30.00', debe: '10.00', saldo_a_favor_disponible: '30.00' }],
    });
    expect(error(await aplicar(contada, '10.00'))).toEqual([409, 'VERSION_DESACTUALIZADA']);
    const { eventos } = await s.leer(`declaraciones/${declarada.id}/historial`);
    expect(eventos.at(-1)).toMatchObject({ tipo: 'SALDO_A_FAVOR', motivo: expect.stringContaining('Bs 30.00') });

    const confirmada = (await s.confirmar(aplicada)).body.data;
    expect(await cuenta()).toMatchObject({ saldo: '10.00', saldo_a_favor: { total: '0.00' } });
    // Lo gastado sostiene esa clase: su origen no se anula antes.
    const [{ origen }] = await s.e.sql(
      `SELECT id_transaccion AS origen FROM contabilidad.partida_abierta WHERE importe < 0 AND id_estudiante = $1`,
      [a],
    );
    expect(error(await s.conta(`transaccion/${origen}/revert`, { motivo: 'Error' }))).toEqual([
      ...[409, 'DOCUMENTO_CON_COBROS'],
    ]);
    const devuelta = await s.contaOk(`declaraciones/${confirmada.id}/devolver`, { motivo: 'Revisar' });
    expect((await cuenta()).saldo_a_favor).toEqual({ total: '30.00', reservado: '30.00', disponible: '0.00' });
    const quitada = (await aplicar(devuelta, '0')).body.data;
    expect(quitada.alumnos[0]).toMatchObject({ saldo_a_favor: '0.00', debe: '40.00' });
    expect((await cuenta()).saldo_a_favor).toMatchObject({ disponible: '30.00' });
  });

  it('si el dinero dejó de estar, se avisa al confirmar y se puede quitar', async () => {
    const { id_transaccion } = await s.darSaldo(a, 30);
    const declarada = await s.dictar([{ id: a, efectivo: '75.00', saldo_a_favor: '30.00' }]);
    await s.contaOk(`transaccion/${id_transaccion}/revert`, { motivo: 'No era de este alumno' });
    expect(error(await s.confirmar(declarada))).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
    const quitada = await aplicar(declarada, '0');
    expect((await s.confirmar(quitada.body.data)).status).toBe(200);
    expect((await cuenta()).saldo).toBe('30.00');
  });
});

describe('Al cobrar la deuda', () => {
  const conDeudaYSaldo = async (saldo: number) => {
    await s.confirmar(await s.dictar([{ id: a, debe: '105.00' }]));
    // Lo que pagó de más por otra clase: el mayor ya cruza lo anterior, así que va antes de la segunda deuda.
    await s.contaOk(`deudas/${a}/cobros`, { efectivo: '105.00' });
    await s.darSaldo(a, saldo);
    await s.confirmar(await s.dictar([{ id: a, debe: '105.00' }], TARDE));
  };

  it('junto con efectivo o solo; no pasa del saldo ni de la deuda, y anular el recibo devuelve las dos cosas', async () => {
    await conDeudaYSaldo(40);
    expect(await cuenta()).toMatchObject({ saldo: '65.00', saldo_a_favor: { disponible: '40.00' } });
    expect((await s.leer('deudas')).alumnos[0]).toMatchObject({ a_favor: '40.00' });
    const cobrar = (datos: Fila, usuario = s.contador) => s.conta(`deudas/${a}/cobros`, datos, usuario);
    expect(error(await cobrar({ saldo_a_favor: '40.01' }))).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
    expect(error(await cobrar({ efectivo: '65.01', saldo_a_favor: '40.00' }))).toEqual([422, 'PAGO_MAYOR_A_LA_DEUDA']);
    expect((await cobrar({ saldo_a_favor: '10.00' }, s.administracion)).status).toBe(403);
    const recibo = (await cobrar({ efectivo: '65.00', saldo_a_favor: '40.00' })).body.data;
    expect(recibo).toMatchObject({
      ...{ efectivo: '65.00', saldo_a_favor: '40.00' },
      aplicado: [{ importe: '105.00', saldo: '0.00' }],
    });
    expect(await cuenta()).toMatchObject({ saldo: '0.00', pendientes: [], saldo_a_favor: { total: '0.00' } });
    await s.contaOk(`recibos/${recibo.id}/anular`, { motivo: 'Billete falso' });
    expect(await cuenta()).toMatchObject({ saldo: '65.00', saldo_a_favor: { disponible: '40.00' } });
    // Solo con saldo: no entra dinero, y se cancela la parte que alcanza.
    const solo = (await cobrar({ saldo_a_favor: '40.00' })).body.data;
    expect(solo).toMatchObject({ efectivo: '0.00', qr: '0.00', saldo_a_favor: '40.00' });
    expect((await cuenta()).pendientes).toMatchObject([{ saldo: '65.00' }]);
  });

  it('dos cobros a la vez, y el mismo enviado dos veces, gastan el saldo una sola vez', async () => {
    await conDeudaYSaldo(40);
    const misma = clave();
    const enviar = (usuario: number, llave: string) =>
      s.e.llamar(
        'post',
        `contabilidad/deudas/${a}/cobros`,
        { saldo_a_favor: '40.00', es_otra: true },
        { usuario, clave: llave },
      );
    const respuestas = await Promise.all([
      ...[enviar(s.contador, misma), enviar(s.contador, misma), enviar(s.contador2, clave())],
    ]);
    const recibos = new Set(respuestas.filter(({ status }) => status === 201).map(({ body }) => body.data.id));
    expect(recibos.size).toBe(1);
    expect(
      respuestas.filter(({ status }) => status !== 201).every((r) => error(r)[1] === 'SALDO_A_FAVOR_INSUFICIENTE'),
    ).toBe(true);
    expect(await cuenta()).toMatchObject({ saldo: '65.00', saldo_a_favor: { total: '0.00' } });
  });

  it('un cobro y una clase a la vez: el saldo lo usa uno solo', async () => {
    await conDeudaYSaldo(40);
    let cerrar!: () => Promise<never>;
    await s.dictar([{ id: a, efectivo: '65.00', saldo_a_favor: '40.00' }], {
      fecha: '2027-03-02',
      soloCerrar: async (accion) => {
        cerrar = accion as () => Promise<never>;
      },
    });
    const respuestas = await Promise.all([cerrar(), s.conta(`deudas/${a}/cobros`, { saldo_a_favor: '40.00' })]);
    expect(respuestas.filter(({ status }) => status < 300)).toHaveLength(1);
    expect(respuestas.map((r) => error(r)[1])).toContain('SALDO_A_FAVOR_INSUFICIENTE');
  });

  it('el tutor no tiene saldo a favor, y el suyo no lo ve otro tutor', async () => {
    await s.darSaldo(a, 20);
    await s.confirmar(await s.dictar([{ id: s.alumnos[1], efectivo: '105.00' }]), { efectivo_recibido: '95.00' });
    const tutor = await s.conta(`rendicion/${s.tutorAna}/cobros`, { saldo_a_favor: '5.00', efectivo: '5.00' });
    expect(error(tutor)).toEqual([422, 'REGLA_NO_CUMPLIDA']);
    const otra = await crearUsuario(s.e, ['CAJERO']);
    expect((await s.e.llamar('get', `contabilidad/deudas/${a}`, undefined, { usuario: otra })).status).toBe(403);
  });
});
