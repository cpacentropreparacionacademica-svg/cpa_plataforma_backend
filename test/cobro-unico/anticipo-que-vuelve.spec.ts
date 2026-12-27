import { descuadres } from '../etapa1/cuadre';
import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { REGLAS } from './reglas';
import { abrirVentanilla, HORAS, Ventanilla } from './ventanilla';

jest.setTimeout(240000);

const motivo = 'De prueba';
const [LUNES8, MARTES9] = ['2027-03-08', '2027-03-09'];

let s: Ventanilla;
beforeEach(async () => {
  s = await abrirVentanilla('cobro_anticipo_vuelve');
});
afterEach(async () => {
  try {
    await enRegla();
  } finally {
    await s.e.cerrar();
  }
});

const enRegla = async () => {
  const mal: Fila = await descuadres(s.e);
  for (const [regla, consulta] of Object.entries(REGLAS)) {
    const filas = await s.e.sql(consulta);
    if (filas.length) mal[regla] = filas;
  }
  expect(mal).toEqual({});
};
const coordina = () => ({ usuario: s.coordinacion, clave: clave() });
const version = async (id: string) =>
  (await s.e.sql(`SELECT version_registro AS v FROM servicios_educativos.cita WHERE id_cita = $1`, [id]))[0].v;
const cambiar = async (id: string, cambios: Fila, alcance?: string) =>
  s.e.ok('patch', `agenda/citas/${id}`, { version: await version(id), cambios, alcance }, coordina());
const cancelar = async (id: string, mas: Fila = {}) =>
  s.e.ok(
    'post',
    `agenda/citas/${id}/cancelar`,
    { version: await version(id), motivo: 'AVISO_ALUMNO', ...mas },
    coordina(),
  );
const deshacer = ({ operacion }: Fila) =>
  s.e.ok('post', `agenda/operaciones/${operacion.id}/deshacer`, undefined, coordina());
const devolver = (importe: string) =>
  s.conta(`deudas/${s.a}/devoluciones`, { importe, motivo, es_otra: true, fuera_de_caja: 'Lo entregó dirección' });
const clase = (id_cita: string, importe = '105.00') => ({ tipo: 'CLASE', id_cita, importe });
const pagar = async (renglones: Fila[], check = true) => {
  const total = renglones.reduce((suma, { importe }) => suma + Number(importe), 0).toFixed(2);
  const cobro = await s.cobrarOk({ id_estudiante: s.a, renglones, efectivo: total, es_otra: true });
  if (check) expect((await s.revisar(cobro.id)).status).toBe(200);
  return cobro;
};
/** Lo que ve quien cobra: de cada clase, lo pagado y lo que falta; y lo que tiene libre. */
const enCaja = async () => {
  const { clases, saldo_a_favor } = await s.verCaja(`cobrar/alumnos/${s.a}`);
  return {
    clases: clases.map(({ pagado, por_pagar }: Fila) => [pagado, por_pagar]),
    libre: saldo_a_favor.disponible,
  };
};
/** La dicta, la cierra con ese pago y la confirma. */
const cobrarClase = async (id: string, fecha: string, pago: Fila, hasta = '16:30', tutor = s.ana) => {
  await s.reloj(`${fecha}T15:00:00`);
  const ana = () => ({ usuario: tutor, clave: clave() });
  await s.e.ok('post', `tutor/citas/${id}/iniciar`, { version: await version(id) }, ana());
  await s.reloj(`${fecha}T${hasta}:00`);
  const alumnos = [{ id: s.a, falta: false, ...pago }];
  const cierre = await s.e.llamar('post', `tutor/citas/${id}/cerrar`, { version: await version(id), alumnos }, ana());
  if (cierre.status !== 200) return error(cierre);
  const confirmada = await s.confirmar(await s.declaracion(id));
  return confirmada.status === 200 ? 'confirmada' : error(confirmada);
};

describe('Varias cosas en un mismo cobro', () => {
  it('dos clases: se confirman las dos', async () => {
    const [una, otra] = [await s.crear({ fecha: LUNES8 }), await s.crear({ fecha: MARTES9 })];
    await pagar([clase(una.id_cita), clase(otra.id_cita)]);
    expect(await cobrarClase(una.id_cita, LUNES8, { saldo_a_favor: '105.00' })).toBe('confirmada');
    await enRegla();
    expect(await cobrarClase(otra.id_cita, MARTES9, { saldo_a_favor: '105.00' })).toBe('confirmada');
    expect(await s.saldo('4.1.01.001')).toBe('210.00');
  });

  it('dos clases, una pagada en parte y en el otro orden: cada una usa lo suyo', async () => {
    const [una, otra] = [await s.crear({ fecha: MARTES9 }), await s.crear({ fecha: LUNES8 })];
    await pagar([clase(una.id_cita, '40.00'), clase(otra.id_cita)]);
    expect(await cobrarClase(otra.id_cita, LUNES8, { saldo_a_favor: '105.00' })).toBe('confirmada');
    expect(await cobrarClase(una.id_cita, MARTES9, { saldo_a_favor: '40.00', efectivo: '65.00' })).toBe('confirmada');
  });

  it('una clase y un anticipo: lo libre se devuelve, paga deudas y clases, igual en caja que en el check', async () => {
    const { id_partida } = await s.deber(s.a, HORAS[0]);
    const { id_cita } = await s.crear({ fecha: LUNES8 });
    await pagar([clase(id_cita), { tipo: 'ANTICIPO', importe: '50.00' }]);
    expect((await enCaja()).libre).toBe('50.00');
    expect((await devolver('20.00')).status).toBe(201);
    const cobro = await s.cobrarOk({
      ...{ id_estudiante: s.a, renglones: [{ tipo: 'DEUDA', id_partida, importe: '20.00' }] },
      ...{ efectivo: '0.00', saldo_a_favor: '20.00' },
    });
    expect((await s.revisar(cobro.id)).status).toBe(200);
    // Quedan 10 libres: ni uno más, porque los 105 son de la clase.
    expect(error(await devolver('10.01'))).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
    expect((await devolver('10.00')).status).toBe(201);
    expect(await cobrarClase(id_cita, LUNES8, { saldo_a_favor: '105.00' })).toBe('confirmada');
  });
});

describe('Una clase o un alumno que vuelven', () => {
  it('si nadie gastó su anticipo, vuelve con él, también en una segunda vez', async () => {
    const { id_cita } = await s.crear({ fecha: LUNES8 });
    await pagar([clase(id_cita)]);
    for (const vez of [1, 2]) {
      const cancelada = await cancelar(id_cita);
      expect([vez, await enCaja()]).toEqual([vez, { clases: [], libre: '105.00' }]);
      await deshacer(cancelada);
      expect([vez, await enCaja()]).toEqual([vez, { clases: [['105.00', '0.00']], libre: '0.00' }]);
    }
    expect(await cobrarClase(id_cita, LUNES8, { saldo_a_favor: '105.00' })).toBe('confirmada');
  });

  it('si se devolvió entero, vuelve por pagar y se puede cobrar otra vez', async () => {
    const { id_cita } = await s.crear({ fecha: LUNES8 });
    await pagar([clase(id_cita)]);
    const cancelada = await cancelar(id_cita);
    expect((await devolver('105.00')).status).toBe(201);
    await deshacer(cancelada);
    expect(await enCaja()).toEqual({ clases: [['0.00', '105.00']], libre: '0.00' });
    await enRegla();
    await pagar([clase(id_cita)]);
    expect(await enCaja()).toEqual({ clases: [['105.00', '0.00']], libre: '0.00' });
    expect(await cobrarClase(id_cita, LUNES8, { saldo_a_favor: '105.00' })).toBe('confirmada');
  });

  it('si se gastó una parte, vuelve con el resto; lo que hay de otro pago queda como saldo libre', async () => {
    const { id_cita } = await s.crear({ fecha: LUNES8 });
    await pagar([clase(id_cita)]);
    let cancelada = await cancelar(id_cita);
    expect((await devolver('35.00')).status).toBe(201);
    await deshacer(cancelada);
    expect(await enCaja()).toEqual({ clases: [['70.00', '35.00']], libre: '0.00' });
    await pagar([{ tipo: 'ANTICIPO', importe: '50.00' }]);
    cancelada = await cancelar(id_cita);
    await deshacer(cancelada);
    expect(await enCaja()).toEqual({ clases: [['70.00', '35.00']], libre: '50.00' });
    // No se pierde: quien cierra la clase puede usarlo.
    expect(await cobrarClase(id_cita, LUNES8, { saldo_a_favor: '105.00' })).toBe('confirmada');
  });

  it.each(['anular', 'revertir'])('no vuelve pagada con dinero de otro cobro, que se puede %s', async (via) => {
    const { id_cita } = await s.crear({ fecha: LUNES8 });
    await pagar([clase(id_cita)]);
    const cancelada = await cancelar(id_cita);
    expect((await devolver('105.00')).status).toBe(201);
    const otro = await pagar([{ tipo: 'ANTICIPO', importe: '105.00' }]);
    await deshacer(cancelada);
    const vuelta = await enCaja();
    const [{ asiento }] = await s.e.sql(
      `SELECT id_transaccion::text AS asiento FROM contabilidad.cobro_caja WHERE id_cobro = $1`,
      [otro.id],
    );
    const ruta = via === 'anular' ? `cobros/${otro.id}/anular` : `transaccion/${asiento}/revert`;
    expect((await s.conta(ruta, { motivo }, s.contador2)).status).toBe(via === 'anular' ? 200 : 201);
    expect([vuelta, await enCaja()]).toEqual([
      { clases: [['0.00', '105.00']], libre: '105.00' },
      { clases: [['0.00', '105.00']], libre: '0.00' },
    ]);
    expect(await cobrarClase(id_cita, LUNES8, { efectivo: '105.00' })).toBe('confirmada');
  });

  it('dos clases canceladas no se quitan el dinero al volver, aunque se haya devuelto lo de una', async () => {
    const [una, otra] = [await s.crear({ fecha: LUNES8 }), await s.crear({ fecha: MARTES9 })];
    await pagar([clase(una.id_cita)]);
    const primera = await cancelar(una.id_cita);
    expect((await devolver('105.00')).status).toBe(201);
    const cobro = await pagar([clase(otra.id_cita)]);
    const segunda = await cancelar(otra.id_cita);
    await deshacer(primera);
    await deshacer(segunda);
    expect(await enCaja()).toEqual({ clases: [['0.00', '105.00'], ['105.00', '0.00']], libre: '0.00' }); // prettier-ignore
    expect((await s.conta(`cobros/${cobro.id}/anular`, { motivo }, s.contador2)).status).toBe(200);
    expect(await enCaja()).toEqual({ clases: [['0.00', '105.00'], ['0.00', '105.00']], libre: '0.00' }); // prettier-ignore
  });

  it('un alumno que se quita y se vuelve a poner, con su dinero devuelto o ya declarado en otra clase', async () => {
    const { id_cita } = await s.crear({ fecha: LUNES8 });
    await pagar([clase(id_cita)]);
    await cambiar(id_cita, { alumnos: [s.b] });
    await cambiar(id_cita, { alumnos: [s.a] });
    expect(await enCaja()).toEqual({ clases: [['105.00', '0.00']], libre: '0.00' });

    await cambiar(id_cita, { alumnos: [s.b] });
    const otra = await s.dictar([{ id: s.a, saldo_a_favor: '105.00' }], HORAS[0]);
    await cambiar(id_cita, { alumnos: [s.a] });
    expect(await enCaja()).toEqual({ clases: [['0.00', '105.00']], libre: '0.00' });
    await enRegla();
    // Que entre dinero y se toque otra cosa de la clase no se lo aparta: ya estaba, no volvió.
    await pagar([{ tipo: 'ANTICIPO', importe: '30.00' }]);
    await cambiar(id_cita, { alumnos: [s.a, s.b] });
    expect(await enCaja()).toEqual({ clases: [['0.00', '105.00']], libre: '30.00' });
    await cambiar(id_cita, { alumnos: [s.a] });
    expect((await devolver('30.00')).status).toBe(201);
    // La que lo declaró lo conserva, y esta se paga aparte.
    expect((await s.confirmar(otra)).status).toBe(200);
    expect(await cobrarClase(id_cita, LUNES8, { saldo_a_favor: '105.00' })).toEqual([
      422,
      'SALDO_A_FAVOR_INSUFICIENTE',
    ]);
  });

  it('no le quita su dinero a otra clase pagada por adelantado', async () => {
    const [una, otra] = [await s.crear({ fecha: LUNES8 }), await s.crear({ fecha: MARTES9 })];
    await pagar([clase(una.id_cita), clase(otra.id_cita)]);
    const cancelada = await cancelar(una.id_cita);
    expect((await devolver('105.00')).status).toBe(201);
    await deshacer(cancelada);
    expect(await enCaja()).toEqual({ clases: [['0.00', '105.00'], ['105.00', '0.00']], libre: '0.00' }); // prettier-ignore
    expect(await cobrarClase(una.id_cita, LUNES8, { efectivo: '105.00' })).toBe('confirmada');
    expect(await cobrarClase(otra.id_cita, MARTES9, { saldo_a_favor: '105.00' })).toBe('confirmada');
  });

  it('el dinero que otra clase declaró con un pago posterior no le quita el suyo', async () => {
    const { id_cita } = await s.crear({ fecha: LUNES8 });
    await pagar([clase(id_cita)]);
    await cambiar(id_cita, { alumnos: [s.b] });
    await s.reloj('2027-03-10T10:00:00');
    await pagar([{ tipo: 'ANTICIPO', importe: '105.00' }]);
    await s.dictar([{ id: s.a, saldo_a_favor: '105.00' }], { fecha: '2027-03-11', ...HORAS[0] });
    await cambiar(id_cita, { alumnos: [s.a] });
    expect((await enCaja()).clases[0]).toEqual(['105.00', '0.00']);
  });

  it('pagada después de su fecha y gastada, no la cubre un pago que tampoco había entrado', async () => {
    const { id_cita } = await s.crear({ fecha: LUNES8 });
    await s.reloj('2027-03-10T10:00:00');
    await pagar([{ tipo: 'ANTICIPO', importe: '70.00' }]);
    await s.reloj('2027-03-11T10:00:00');
    await pagar([clase(id_cita)]);
    await cambiar(id_cita, { alumnos: [s.b] });
    // Los 105 de la clase se van; quedan 70 del otro pago, que a la fecha de la clase no existían.
    const usado = await s.dictar([{ id: s.a, saldo_a_favor: '105.00' }], { fecha: '2027-03-11', ...HORAS[1] });
    expect((await s.confirmar(usado)).status).toBe(200);
    await cambiar(id_cita, { alumnos: [s.a] });
    const [[pagado]] = (await enCaja()).clases;
    expect(pagado).toBe('0.00');
    expect(await cobrarClase(id_cita, LUNES8, { efectivo: '105.00' })).toBe('confirmada');
  });

  it('una serie entera que vuelve reparte lo que queda, sin contarlo dos veces', async () => {
    const { id_cita } = await s.crear({ fecha: LUNES8, repeticion: { dias: [1], termina: { tras: 3 } } });
    const citas = await s.e.sql(
      `SELECT id_cita::text AS id FROM servicios_educativos.cita WHERE estado = 'PROGRAMADA' ORDER BY inicio`,
    );
    expect(citas).toHaveLength(3);
    await pagar(citas.map(({ id }) => clase(id)));
    const cancelada = await cancelar(id_cita, { alcance: 'TODAS' });
    expect(await enCaja()).toEqual({ clases: [], libre: '315.00' });
    expect((await devolver('150.00')).status).toBe(201);
    await deshacer(cancelada);
    const { clases, libre } = await enCaja();
    const pagado = clases.reduce((suma: number, [importe]: string[]) => suma + Number(importe), 0);
    expect([pagado, libre]).toEqual([165, '0.00']);
    for (const [importe, falta] of clases) expect(Number(importe) + Number(falta)).toBe(105);
  });

  it('reprogramada, su anticipo la sigue; al deshacerlo vuelve entero, y gastado no', async () => {
    const { id_cita } = await s.crear({ fecha: LUNES8 });
    await pagar([clase(id_cita)]);
    const reprogramar = async () =>
      s.e.ok(
        'post',
        `agenda/citas/${id_cita}/reprogramar`,
        {
          ...{ version: await version(id_cita), fecha: MARTES9, hora_inicio: '15:00', hora_fin: '16:30' },
          ...{ motivo: 'AVISO_ALUMNO' },
        },
        coordina(),
      );
    const movida = await reprogramar();
    expect(await enCaja()).toEqual({ clases: [['105.00', '0.00']], libre: '0.00' });
    await deshacer(movida);
    expect(await enCaja()).toEqual({ clases: [['105.00', '0.00']], libre: '0.00' });

    await reprogramar();
    const [{ id }] = await s.e.sql(
      `SELECT id_cita::text AS id FROM servicios_educativos.cita WHERE id_cita_anterior = $1 AND estado_registro = 'Activo'`,
      [id_cita],
    );
    const cancelada = await cancelar(id);
    expect((await devolver('105.00')).status).toBe(201);
    await deshacer(cancelada);
    expect(await enCaja()).toEqual({ clases: [['0.00', '105.00']], libre: '0.00' });
  });

  it('una clase que contabilidad devuelve a la bandeja', async () => {
    const [una, otra] = [await s.crear({ fecha: LUNES8 }), await s.crear({ fecha: MARTES9 })];
    await pagar([clase(una.id_cita), clase(otra.id_cita)]);
    // Pagada con su anticipo: al devolverla, el dinero vuelve a ser suyo.
    expect(await cobrarClase(una.id_cita, LUNES8, { saldo_a_favor: '105.00' })).toBe('confirmada');
    const primera = await s.declaracion(una.id_cita);
    await s.contaOk(`declaraciones/${primera.id}/devolver`, { motivo });
    expect(await s.e.sql(`SELECT * FROM contabilidad.anticipo_gastado WHERE importe > 0`)).toEqual([]);
    expect((await enCaja()).libre).toBe('0.00');
    expect((await s.confirmar(await s.declaracion(una.id_cita))).status).toBe(200);
    // Cobrada en efectivo: el anticipo quedó libre y se devolvió. Ya no es de la clase.
    expect(await cobrarClase(otra.id_cita, MARTES9, { efectivo: '105.00' })).toBe('confirmada');
    expect((await devolver('105.00')).status).toBe(201);
    const segunda = await s.declaracion(otra.id_cita);
    await s.contaOk(`declaraciones/${segunda.id}/devolver`, { motivo });
    await enRegla();
    expect((await s.confirmar(await s.declaracion(otra.id_cita))).status).toBe(200);
  });

  it('antes del check el dinero aún no entró: nadie pudo gastarlo y vuelve entero', async () => {
    const { id_cita } = await s.crear({ fecha: LUNES8 });
    const cobro = await pagar([clase(id_cita)], false);
    const cancelada = await cancelar(id_cita);
    expect(error(await devolver('105.00'))).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
    await deshacer(cancelada);
    expect((await enCaja()).clases).toEqual([['105.00', '0.00']]);
    expect((await s.revisar(cobro.id)).status).toBe(200);
    expect(await cobrarClase(id_cita, LUNES8, { saldo_a_favor: '105.00' })).toBe('confirmada');
  });

  it('a la vez que se devuelve el dinero: gana uno y la clase dice la verdad', async () => {
    for (const vez of [0, 1, 2, 3, 4]) {
      const { id_cita } = await s.crear({ fecha: `2027-03-${String(8 + vez).padStart(2, '0')}` });
      await pagar([clase(id_cita)]);
      const cancelada = await cancelar(id_cita);
      const [vuelta] = await Promise.all([devolver('105.00'), deshacer(cancelada)]);
      const { clases, libre } = await enCaja();
      const devuelto = vuelta.status === 201;
      if (!devuelto) expect(error(vuelta)).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
      expect([clases, libre]).toEqual([[devuelto ? ['0.00', '105.00'] : ['105.00', '0.00']], '0.00']);
      await enRegla();
      await cancelar(id_cita);
      if (!devuelto) expect((await devolver('105.00')).status).toBe(201);
    }
  });
});

describe('Una clase ya pagada que cambia', () => {
  it('más corta: lo que sobra queda a favor al confirmarla; más larga: falta la diferencia', async () => {
    const [una, otra] = [await s.crear({ fecha: LUNES8 }), await s.crear({ fecha: MARTES9 })];
    await pagar([clase(una.id_cita), clase(otra.id_cita)]);
    await cambiar(una.id_cita, { hora_fin: '16:00' });
    await cambiar(otra.id_cita, { hora_fin: '17:30' });
    expect(await enCaja()).toEqual({ clases: [['105.00', '0.00'], ['105.00', '70.00']], libre: '0.00' }); // prettier-ignore
    expect(await cobrarClase(una.id_cita, LUNES8, { saldo_a_favor: '70.00' }, '16:00')).toBe('confirmada');
    expect(await enCaja()).toEqual({ clases: [['105.00', '70.00']], libre: '35.00' });
    expect((await devolver('35.00')).status).toBe(201);
    const pago = { saldo_a_favor: '105.00', efectivo: '70.00' };
    expect(await cobrarClase(otra.id_cita, MARTES9, pago, '17:30')).toBe('confirmada');
  });

  it('con un precio acordado y otro tutor', async () => {
    await s.e.sql(
      `INSERT INTO servicios_educativos.tarifa_clase (precio_hora, vigente_desde, id_tutor) VALUES (50, '2020-01-01', $1)`,
      [s.tutorBeto],
    );
    const { id_cita } = await s.crear({ fecha: LUNES8 });
    await cambiar(id_cita, { acuerdos: [{ id_estudiante: s.a, total_acordado: '90.00', motivo_rebaja: 'PROMOCION' }] });
    await pagar([clase(id_cita, '90.00')]);
    await cambiar(id_cita, { id_tutor: s.tutorBeto });
    expect(await enCaja()).toEqual({ clases: [['90.00', '0.00']], libre: '0.00' });
    expect(await cobrarClase(id_cita, LUNES8, { saldo_a_favor: '60.00' }, '16:30', s.beto)).toBe('confirmada');
    expect((await enCaja()).libre).toBe('30.00');
  });

  it('no paga lo que otra declaró con un asiento a mano que se revirtió', async () => {
    const manual = await s.darSaldo(s.a, 105);
    const declarada = await s.dictar([{ id: s.a, saldo_a_favor: '105.00' }], HORAS[0]);
    const { id_cita } = await s.crear({ fecha: LUNES8 });
    await pagar([clase(id_cita)]);
    expect((await s.conta(`transaccion/${manual.id_transaccion}/revert`, { motivo })).status).toBeLessThan(300);
    expect(error(await s.confirmar(declarada))).toEqual([422, 'SALDO_A_FAVOR_INSUFICIENTE']);
    expect(await cobrarClase(id_cita, LUNES8, { saldo_a_favor: '105.00' })).toBe('confirmada');
    // Con dinero nuevo de esa fecha, la otra también se confirma.
    await s.darSaldo(s.a, 105);
    expect((await s.confirmar(await s.leer(`declaraciones/${declarada.id}`))).status).toBe(200);
  });
});
