import type { Fila } from '../etapa1/entorno';
import { clave, LUNES } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { REGLAS } from './reglas';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';

jest.setTimeout(300000);

const motivo = 'De prueba';
let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('cobro_por_confirmar');
});
afterEach(async () => {
  try {
    await s.cuadra();
    for (const [regla, consulta] of Object.entries(REGLAS))
      expect([regla, await s.e.sql(consulta)]).toEqual([regla, []]);
  } finally {
    await s.e.cerrar();
  }
});

const ficha = (id = s.a) => s.verCaja(`cobrar/alumnos/${id}`);
/** Lo que debe en libros, lo que tiene a favor y lo que falta de lo que nadie confirmó. */
const cuenta = async (id = s.a) => {
  const { debe, saldo_a_favor, por_confirmar } = await ficha(id);
  return [debe, saldo_a_favor.disponible, por_confirmar.map(({ por_pagar }: Fila) => por_pagar)];
};
const pagar = (id_declaracion: string, importe: string, mas: Fila = {}) => ({
  ...{ id_estudiante: s.a, renglones: [{ tipo: 'POR_CONFIRMAR', id_declaracion, importe }], efectivo: importe },
  ...mas,
});
const check = async ({ id }: Fila) => expect((await s.revisar(id)).status).toBe(200);
const actual = ({ id }: Fila) => s.leer(`declaraciones/${id}`);
const confirmarla = async (declarada: Fila) => {
  const { status, body } = await s.confirmar(await actual(declarada));
  expect([status, body.error]).toEqual([200, undefined]);
  return body.data as Fila;
};
const devolver = (declarada: Fila) => s.conta(`declaraciones/${declarada.id}/devolver`, { motivo });
const debiendo = (debe = '105.00', opciones: Fila = HORAS[0]) => {
  const efectivo = (105 - Number(debe)).toFixed(2);
  return s.dictar([{ id: s.a, debe, ...(Number(efectivo) ? { efectivo } : {}) }], opciones);
};
const corregirla = async (declarada: Fila, alumno: Fila) => {
  await s.contaOk(`declaraciones/${declarada.id}/observar`, {
    ...{ version_fila: (await actual(declarada)).version_fila, motivo },
  });
  const [{ id, version }] = await s.e.sql(
    `SELECT c.id_cita AS id, c.version_registro AS version FROM servicios_educativos.cita c
       JOIN contabilidad.declaracion_cobro d USING (id_cita) WHERE d.id_declaracion = $1`,
    [declarada.id],
  );
  const cuerpo = { version, alumnos: [{ id: s.a, falta: false, ...alumno }] };
  return s.e.ok('post', `tutor/citas/${id}/corregir`, cuerpo, { usuario: s.ana, clave: clave() });
};

/** Una matrícula de 400 con 100 pagados. */
const matricularDebiendo = async () => {
  const curso = await s.e.ok(
    'post',
    'registros/curso',
    {
      ...{ curso: { nombre: 'Verano', cupo: 5 }, precio: '400', id_tutor: s.tutorBeto },
      ...{ fecha_inicio: '2027-03-01', fecha_fin: '2027-03-31' },
      horario: [{ dia: 'martes', desde: '06:00', hasta: '07:00' }],
    },
    { usuario: s.administracion, clave: clave() },
  );
  const matricula = { id_curso_version: curso.id_curso_version, id_estudiante: s.a };
  const cobroInicial = { efectivo: '100.00', debe: '300.00' };
  const { id_inscripcion } = await s.e.ok(
    'post',
    'registros/matricula',
    { ...matricula, cobro: cobroInicial },
    { usuario: s.coordinacion, clave: clave() },
  );
  return id_inscripcion as string;
};

describe('Una clase que quedó debiendo y nadie confirmó', () => {
  it('se ve en caja, se cobra ahí y al confirmarla no deja deuda ni saldo', async () => {
    const declarada = await debiendo();
    expect((await ficha()).por_confirmar).toEqual([
      {
        ...{ tipo: 'CLASE', id: declarada.id, numero: declarada.numero, fecha: LUNES },
        ...{ concepto: expect.stringMatching(/ · 01\/03\/2027 08:00$/), tutor: expect.any(String) },
        ...{ debe: '105.00', por_pagar: '105.00' },
      },
    ]);
    expect((await s.previa(pagar(declarada.id, '105.00'))).body.data).toMatchObject({ total: '105.00' });
    const cobro = await s.cobrarOk(pagar(declarada.id, '105.00'));
    expect(cobro.renglones[0]).toMatchObject({ tipo: 'POR_CONFIRMAR', id_declaracion: declarada.id });
    // No se cobra dos veces: ni a ella, ni como dinero suelto que parezca perdido.
    expect(await ficha()).toMatchObject({
      por_confirmar: [{ debe: '105.00', por_pagar: '0.00' }],
      cobrado_por_revisar: [],
    });
    expect(error(await s.cobrar(pagar(declarada.id, '1.00')))).toEqual([422, 'PAGO_MAYOR_A_LA_DEUDA']);
    const vista = await actual(declarada);
    expect(vista.alumnos[0]).toMatchObject({ debe: '105.00', pagado_en_caja: '105.00' });
    expect(vista.asiento_propuesto.lineas.map(({ concepto }: Fila) => concepto)).toEqual(['SALDO_A_FAVOR', 'INGRESO']);
    // Primero el check del cobro.
    expect(error(await s.confirmar(vista))).toEqual([409, 'COBRO_POR_REVISAR']);
    await check(cobro);
    const hecha = await confirmarla(declarada);
    const lineas = ({ asiento_propuesto }: Fila) =>
      asiento_propuesto.lineas.map(({ concepto, debe, haber }: Fila) => [concepto, debe, haber]);
    expect(lineas(hecha)).toEqual(lineas(vista));
    expect(await cuenta()).toEqual(['0.00', '0.00', []]);
  });

  it('por partes, en QR y efectivo; lo que falta queda como deuda', async () => {
    const declarada = await debiendo('80.00');
    const mixto = { efectivo: '20.00', qr: '15.00', referencia_qr: 'QR-9' };
    const uno = await s.cobrarOk(pagar(declarada.id, '35.00', mixto));
    expect(await cuenta()).toEqual(['0.00', '0.00', ['45.00']]);
    const otro = await s.cobrarOk(pagar(declarada.id, '30.00'), s.cajero2);
    await check(uno);
    await check(otro);
    expect(await cuenta()).toEqual(['0.00', '0.00', ['15.00']]);
    await confirmarla(declarada);
    expect(await cuenta()).toEqual(['15.00', '0.00', []]);
  });

  it('si la corrigen a menos, sobra a su favor; si la corrigen a más, falta la diferencia', async () => {
    const [una, otra] = [await debiendo(), await debiendo('60.00', HORAS[1])];
    for (const [declarada, importe] of [
      [una, '105.00'],
      [otra, '60.00'],
    ] as Array<[Fila, string]>)
      await check(await s.cobrarOk(pagar(declarada.id, importe)));
    // Resulta que había pagado 65 al tutor, y en la otra nada.
    await corregirla(una, { efectivo: '65.00', debe: '40.00' });
    await corregirla(otra, { debe: '105.00' });
    expect(await cuenta()).toEqual(['0.00', '0.00', ['0.00', '45.00']]);
    await confirmarla(una);
    await confirmarla(otra);
    expect(await cuenta()).toEqual(['45.00', '65.00', []]);
  });

  it('corregida con su propio dinero a favor, no se cuenta dos veces', async () => {
    const declarada = await debiendo();
    await check(await s.cobrarOk(pagar(declarada.id, '100.00')));
    await corregirla(declarada, { saldo_a_favor: '100.00', debe: '5.00' });
    await s.darSaldo(s.a, 20);
    // Lo que ya usa no le reserva nada más del resto de su saldo.
    expect(await cuenta()).toEqual(['0.00', '20.00', ['5.00']]);
    await confirmarla(declarada);
    expect(await cuenta()).toEqual(['5.00', '20.00', []]);
  });

  it('no gasta ni libera el saldo que el tutor ya había apartado para ella', async () => {
    await s.darSaldo(s.a, 50);
    const declarada = await s.dictar([{ id: s.a, saldo_a_favor: '50.00', debe: '55.00' }], HORAS[0]);
    expect(await cuenta()).toEqual(['0.00', '0.00', ['55.00']]);
    const cobro = await s.cobrarOk(pagar(declarada.id, '55.00'));
    expect(await cuenta()).toEqual(['0.00', '0.00', ['0.00']]);
    await check(cobro);
    expect(await cuenta()).toEqual(['0.00', '0.00', ['0.00']]);
    // Anularlo no toca los 50 que declaró.
    expect((await s.conta(`cobros/${cobro.id}/anular`, { motivo })).status).toBe(200);
    expect(await cuenta()).toEqual(['0.00', '0.00', ['55.00']]);
    await check(await s.cobrarOk(pagar(declarada.id, '55.00', { es_otra: true })));
    await confirmarla(declarada);
    expect(await cuenta()).toEqual(['0.00', '0.00', []]);
  });

  it('el cobro se corrige, se anula y se paga con saldo a favor', async () => {
    await s.darSaldo(s.a, 40);
    const declarada = await debiendo();
    const cobro = await s.cobrarOk(pagar(declarada.id, '105.00'));
    const { version_fila } = cobro;
    const cuerpo = { ...pagar(declarada.id, '90.00', { efectivo: '50.00', saldo_a_favor: '40.00' }), version_fila };
    expect((await s.caja(`cobros/${cobro.id}/corregir`, cuerpo)).status).toBe(200);
    expect(await cuenta()).toEqual(['0.00', '0.00', ['15.00']]);
    await check(cobro);
    await confirmarla(declarada);
    expect(await cuenta()).toEqual(['15.00', '0.00', []]);
    // Ya confirmada, no se cobra por aquí.
    expect(error(await s.cobrar(pagar(declarada.id, '15.00')))).toEqual([422, 'REFERENCIA_INEXISTENTE']);
  });

  it('contabilidad la devuelve y la vuelve a confirmar: usa el mismo dinero', async () => {
    const declarada = await debiendo();
    await check(await s.cobrarOk(pagar(declarada.id, '105.00')));
    await confirmarla(declarada);
    expect((await devolver(declarada)).status).toBe(200);
    expect(await cuenta()).toEqual(['0.00', '0.00', []]);
    await confirmarla(declarada);
    expect(await cuenta()).toEqual(['0.00', '0.00', []]);
  });

  it('pagada otro día, se asienta con esa fecha y no antes', async () => {
    const declarada = await debiendo();
    await s.reloj('2027-03-04T09:00:00');
    await check(await s.cobrarOk(pagar(declarada.id, '105.00')));
    const antes = await s.confirmar(await actual(declarada), { fecha_contable: '2027-03-02' });
    expect(error(antes)).toEqual([422, 'FECHA_INVALIDA']);
    expect(await confirmarla(declarada)).toMatchObject({ fecha: LUNES, fecha_contable: '2027-03-04' });
    expect(await cuenta()).toEqual(['0.00', '0.00', []]);
  });

  it('con dos alumnos, cada uno paga lo suyo', async () => {
    const declarada = await s.dictar([
      { id: s.a, debe: '105.00' },
      { id: s.b, debe: '105.00' },
    ]);
    await check(await s.cobrarOk(pagar(declarada.id, '105.00')));
    await check(await s.cobrarOk(pagar(declarada.id, '25.00', { id_estudiante: s.b })));
    await confirmarla(declarada);
    expect([await cuenta(), await cuenta(s.b)]).toEqual([
      ['0.00', '0.00', []],
      ['80.00', '0.00', []],
    ]);
  });

  it('una falta que se cobra; el lote da los dos checks en su orden', async () => {
    const falta = await s.dictar([{ id: s.a, falta: true, debe: '52.50' }], HORAS[2]);
    expect((await ficha()).por_confirmar).toMatchObject([
      { tipo: 'FALTA', concepto: expect.stringMatching(/^Falta a /) },
    ]);
    const cobro = await s.cobrarOk(pagar(falta.id, '52.50'));
    const documentos = [
      { tipo: 'CLASE', id: falta.id, version_fila: (await actual(falta)).version_fila },
      { tipo: 'COBRO', id: cobro.id, version_fila: cobro.version_fila },
    ];
    const lote = await s.conta('por-revisar/check', { documentos });
    expect([lote.status, lote.body.error]).toEqual([200, undefined]);
    expect(await cuenta()).toEqual(['0.00', '0.00', []]);
  });

  it('lo que pagó antes de la clase cubre lo que el tutor puso como deuda', async () => {
    const cita = await s.crear({ fecha: LUNES, hora_inicio: '08:00', hora_fin: '09:30' });
    const renglones = [{ tipo: 'CLASE', id_cita: cita.id_cita, importe: '105.00' }];
    await check(await s.cobrarOk({ id_estudiante: s.a, renglones, efectivo: '105.00' }));
    const opciones = { usuario: s.ana, clave: clave() };
    await s.reloj(`${LUNES}T08:00:00`);
    await s.e.ok('post', `tutor/citas/${cita.id_cita}/iniciar`, { version: 1 }, opciones);
    await s.reloj(`${LUNES}T09:30:00`);
    const cierre = { version: 2, alumnos: [{ id: s.a, falta: false, debe: '105.00' }] };
    await s.e.ok('post', `tutor/citas/${cita.id_cita}/cerrar`, cierre, { ...opciones, clave: clave() });
    expect(await cuenta()).toEqual(['0.00', '0.00', ['0.00']]);
    await confirmarla(await s.declaracion(cita.id_cita));
    expect(await cuenta()).toEqual(['0.00', '0.00', []]);
  });

  it('un alumno de baja la paga; la de otro alumno no se le cobra', async () => {
    const declarada = await debiendo();
    expect(error(await s.cobrar(pagar(declarada.id, '105.00', { id_estudiante: s.b })))).toEqual([
      422,
      'REFERENCIA_INEXISTENTE',
    ]);
    await s.e.sql(`UPDATE persona.persona_estudiante SET estado_registro = false WHERE id_persona = $1`, [s.a]);
    expect((await ficha()).alumno).toMatchObject({ activo: false });
    await check(await s.cobrarOk(pagar(declarada.id, '105.00')));
    await confirmarla(declarada);
  });

  it('a la vez que la confirman: o la cubre, o el cajero sabe que ya es una deuda', async () => {
    for (const hora of HORAS.slice(0, 4)) {
      const declarada = await debiendo('105.00', hora);
      const [cobro, confirmada] = await Promise.all([
        s.cobrar(pagar(declarada.id, '105.00', { es_otra: true })),
        s.confirmar(declarada),
      ]);
      const codigos = [cobro, confirmada].map(({ status, body }) => (status < 300 ? 'ok' : body.error.code));
      expect([
        ['ok', 'COBRO_POR_REVISAR'],
        ['REFERENCIA_INEXISTENTE', 'ok'],
      ]).toContainEqual(codigos);
    }
  });

  it('dos cajas a la vez: solo una la cobra', async () => {
    const declarada = await debiendo();
    const envios = [s.cajero, s.cajero2].map((quien) => s.cobrar(pagar(declarada.id, '105.00'), quien));
    expect((await Promise.all(envios)).map(({ status }) => status).sort()).toEqual([201, 422]);
  });
});

describe('Lo que no tiene una clase abierta', () => {
  it('una cancelación tardía: se cobra, se confirma y se devuelve; deshecha, el dinero queda a favor', async () => {
    await s.reloj(`${LUNES}T08:00:00`);
    const cancelar = async (hora_inicio: string, hora_fin: string) => {
      const cita = await s.crear({ hora_inicio, hora_fin });
      const cuerpo = { version: 1, motivo: 'AVISO_ALUMNO' };
      const { operacion } = await s.e.ok('post', `tutor/citas/${cita.id_cita}/cancelar`, cuerpo, {
        ...{ usuario: s.ana, clave: clave() },
      });
      return { declarada: await s.declaracion(cita.id_cita), operacion };
    };
    const una = await cancelar('10:00', '11:00');
    expect((await ficha()).por_confirmar).toMatchObject([
      { tipo: 'CANCELACION_TARDIA', debe: '35.00', concepto: expect.stringMatching(/^Cancelación tardía de /) },
    ]);
    await check(await s.cobrarOk(pagar(una.declarada.id, '35.00')));
    expect(await cuenta()).toEqual(['0.00', '0.00', ['0.00']]);
    await confirmarla(una.declarada);
    expect(await cuenta()).toEqual(['0.00', '0.00', []]);
    expect((await devolver(una.declarada)).status).toBe(200);
    expect(await cuenta()).toEqual(['0.00', '0.00', []]);
    await confirmarla(una.declarada);

    const otra = await cancelar('12:00', '13:00');
    const cobro = await s.cobrarOk(pagar(otra.declarada.id, '35.00', { es_otra: true }));
    const deshacer = { usuario: s.ana, clave: clave() };
    await s.e.ok('post', `tutor/operaciones/${otra.operacion.id}/deshacer`, undefined, deshacer);
    expect(await ficha()).toMatchObject({
      por_confirmar: [],
      cobrado_por_revisar: [{ id: cobro.id, importe: '35.00' }],
    });
    await check(cobro);
    expect(await cuenta()).toEqual(['0.00', '35.00', []]);
  });

  it('una matrícula: lo que debía se paga en caja, también en partes, y se puede devolver', async () => {
    await matricularDebiendo();
    const [porPagar] = (await ficha()).por_confirmar;
    expect(porPagar).toMatchObject({
      ...{ tipo: 'MATRICULA', debe: '300.00', por_pagar: '300.00', tutor: null },
      concepto: expect.stringMatching(/^Matrícula en .*Verano/),
    });
    await check(await s.cobrarOk(pagar(porPagar.id, '120.00')));
    await check(await s.cobrarOk(pagar(porPagar.id, '80.00')));
    // Su dinero está apartado para ella: no paga otra cosa.
    expect(await cuenta()).toEqual(['0.00', '0.00', ['100.00']]);
    await confirmarla(porPagar);
    expect(await cuenta()).toEqual(['100.00', '0.00', []]);
    expect(error(await devolver(porPagar))).toEqual([200, undefined]);
    expect(await cuenta()).toEqual(['0.00', '0.00', ['100.00']]);
    await check(await s.cobrarOk(pagar(porPagar.id, '100.00')));
    await confirmarla(porPagar);
    expect(await cuenta()).toEqual(['0.00', '0.00', []]);
  });

  it.each(['anular', 'revertir'])(
    'devueltas tras gastar lo que se les pagó, no toman dinero de otro cobro, que se puede %s',
    async (via) => {
      const declarada = await debiendo();
      const inscripcion = await matricularDebiendo();
      const matricula = (await ficha()).por_confirmar.find(({ tipo }: Fila) => tipo === 'MATRICULA');
      await check(await s.cobrarOk(pagar(declarada.id, '105.00')));
      await check(await s.cobrarOk(pagar(matricula.id, '300.00')));
      // Resulta que sí habían pagado: lo de caja queda libre y se les devuelve.
      await corregirla(declarada, { efectivo: '105.00' });
      await confirmarla(declarada);
      const { version_fila } = await actual(matricula);
      await s.contaOk(`declaraciones/${matricula.id}/observar`, { version_fila, motivo });
      const corregida = { version_fila: (await actual(matricula)).version_fila, cobro: { efectivo: '400.00' } };
      await s.e.ok('post', `registros/matriculas/${inscripcion}/corregir-cobro`, corregida, {
        ...{ usuario: s.coordinacion, clave: clave() },
      });
      await confirmarla(matricula);
      const gastar = { importe: '405.00', motivo, fuera_de_caja: 'Lo entregó dirección' };
      expect((await s.conta(`deudas/${s.a}/devoluciones`, gastar)).status).toBe(201);
      const otro = await s.cobrarOk({
        ...{ id_estudiante: s.a, renglones: [{ tipo: 'ANTICIPO', importe: '405.00' }], efectivo: '405.00' },
      });
      await check(otro);
      expect((await devolver(declarada)).status).toBe(200);
      expect((await devolver(matricula)).status).toBe(200);
      const libre = (await cuenta())[1];
      const [{ asiento }] = await s.e.sql(
        `SELECT id_transaccion::text AS asiento FROM contabilidad.cobro_caja WHERE id_cobro = $1`,
        [otro.id],
      );
      const ruta = via === 'anular' ? `cobros/${otro.id}/anular` : `transaccion/${asiento}/revert`;
      expect([libre, (await s.conta(ruta, { motivo }, s.contador2)).status]).toEqual([
        ...['405.00', via === 'anular' ? 200 : 201],
      ]);
      expect((await cuenta())[1]).toBe('0.00');
      await confirmarla(declarada);
      await confirmarla(matricula);
    },
  );
});
