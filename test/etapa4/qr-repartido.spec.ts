import type { Response } from 'supertest';
import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave } from '../etapa3/agenda';
import { Cobros, crearCobros, error } from './cobros';

jest.setTimeout(240000);

let s: Cobros;
beforeEach(async () => {
  s = await crearCobros('qr_repartido');
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});

type Hora = [inicio: string, fin: string, tutor?: 'ana' | 'beto'];
const HORAS: Hora[] = [
  ['09:00', '10:30'],
  ['11:00', '12:30'],
  ['15:00', '16:30'],
  ['17:00', '18:30'],
];
const dictar = (alumnos: Fila[], [inicio, fin, tutor = 'ana']: Hora = HORAS[0]) =>
  s.dictar(alumnos, { inicio, fin, tutor, aula: tutor === 'ana' ? s.aula : s.aula2 });
/** Un cierre que debe rechazarse. La clase se cierra después como deuda: no puede quedar abierta. */
const intento = async (alumnos: Fila[], [inicio, fin]: Hora) => {
  const respuesta = (await s.dictar(alumnos, { inicio, fin, soloCerrar: (cerrar) => cerrar() })) as unknown as Response;
  const [{ id }] = await s.e.sql(`SELECT id_cita AS id FROM servicios_educativos.cita WHERE estado = 'EN_CURSO'`);
  const deuda = alumnos.map((alumno) => ({ id: alumno.id, falta: false, debe: '105.00' }));
  await s.e.ok('post', `tutor/citas/${id}/cerrar`, { version: 2, alumnos: deuda }, { usuario: s.ana, clave: clave() });
  return respuesta;
};
/** Paga 105 con el QR indicado. */
const conQr = (i: number, datos: Fila = {}) => ({ id: s.alumnos[i], qr: '105.00', referencia_qr: 'HNOS-1', ...datos });
const pagoQr = (referencia = 'HNOS-1') => s.leer(`pagos-qr/${referencia}`);

describe('Un pago por QR para varias clases', () => {
  it('dos hermanos con un solo pago: cada clase usa su parte y el contador lo ve junto', async () => {
    const una = await dictar([conQr(0, { qr_total: '210.00' })]);
    expect(una.alumnos[0].pago_qr).toMatchObject({ total: '210.00', total_escrito: true, disponible: '105.00' });
    // El segundo no necesita repetir el total, y la referencia se compara sin guiones ni mayúsculas.
    const dos = await dictar([conQr(1, { referencia_qr: 'hnos 1' })], HORAS[1]);
    const pago = await pagoQr();
    expect(pago).toMatchObject({ total: '210.00', asignado: '210.00', disponible: '0.00' });
    expect(pago.partes.map(({ documento, tipo, importe }: Fila) => [documento, tipo, importe])).toEqual([
      [una.numero, 'DECLARACION', '105.00'],
      [dos.numero, 'DECLARACION', '105.00'],
    ]);
    expect((await s.declaracion(una.id_cita)).alumnos[0].pago_qr).toEqual(pago);
    expect(dos.alumnos[0].pago_qr).toEqual(pago);
    for (const clase of [una, dos]) expect((await s.confirmar(clase)).status).toBe(200);
    expect((await pagoQr()).partes.map(({ estado }: Fila) => estado)).toEqual(['CONFIRMADA', 'CONFIRMADA']);

    const agotado = await intento([conQr(2, { qr: '5.00', debe: '100.00' })], HORAS[2]);
    expect(error(agotado)).toEqual([409, 'REFERENCIA_QR_REPETIDA']);
    expect(agotado.body.error).toMatchObject({ index: 0, disponible: '0.00', field: 'referencia_qr' });
    // Contabilidad sí ve con qué se comparte.
    const suyo = await s.conta('paquetes', {
      ...{ id_estudiante: s.alumnos[2], minutos: 60, precio: '5.00', qr: '5.00', referencia_qr: 'HNOS-1' },
    });
    expect(error(suyo)).toEqual([409, 'REFERENCIA_QR_REPETIDA']);
    expect(suyo.body.error).toMatchObject({ total: '210.00', documentos: [una.numero, dos.numero] });
    expect(suyo.body.message).toContain(una.numero);
  });

  it('nunca pasa de lo pagado, ni por un centavo; lo que cabe, sí', async () => {
    await dictar([conQr(0, { qr_total: '150.00' })]);
    const pasa = await intento([conQr(1, { qr: '45.01', debe: '59.99' })], HORAS[1]);
    expect(error(pasa)).toEqual([409, 'QR_EXCEDE_DISPONIBLE']);
    expect(pasa.body.error).toMatchObject({ field: 'qr', index: 0, disponible: '45.00' });
    await dictar([conQr(1, { qr: '45.00', debe: '60.00' })], HORAS[2]);
    expect(await pagoQr()).toMatchObject({ disponible: '0.00' });
    const corto = await intento([conQr(2, { referencia_qr: 'OTRO', qr_total: '104.99' })], HORAS[3]);
    expect(error(corto)).toEqual([409, 'QR_EXCEDE_DISPONIBLE']);
  });

  it('sin total escrito vale lo declarado; el siguiente puede escribirlo, y dos totales distintos se rechazan', async () => {
    await dictar([conQr(0)]);
    expect(await pagoQr()).toMatchObject({ total: '105.00', total_escrito: false, disponible: '0.00' });
    expect(error(await intento([conQr(1)], HORAS[1]))).toEqual([409, 'REFERENCIA_QR_REPETIDA']);
    await dictar([conQr(1, { qr_total: '210.00' })], HORAS[2]);
    expect(await pagoQr()).toMatchObject({ total: '210.00', total_escrito: true, disponible: '0.00' });
    const distinto = await intento([conQr(2, { qr_total: '315.00' })], HORAS[3]);
    expect(error(distinto)).toEqual([409, 'QR_TOTAL_DISTINTO']);
    expect(distinto.body.error).toMatchObject({ field: 'qr_total', disponible: '0.00' });
  });

  it('el contador corrige el total mirando el banco, nunca por debajo de lo usado', async () => {
    await dictar([conQr(0, { qr_total: '200.00' })]);
    const corregir = (cuerpo: Fila, usuario = s.contador) =>
      s.e.llamar('put', 'contabilidad/pagos-qr/HNOS-1', cuerpo, { usuario, clave: clave() });
    const motivo = 'El banco dice 210';
    expect((await corregir({ total: '210.00', motivo }, s.administracion)).status).toBe(403);
    expect(error(await corregir({ total: '210.00' }))[0]).toBe(400);
    expect(error(await corregir({ total: '104.99', motivo }))).toEqual([409, 'QR_EXCEDE_DISPONIBLE']);
    const { body } = await corregir({ total: '210.00', motivo });
    expect(body.data).toMatchObject({ total: '210.00', disponible: '105.00', correccion: { motivo } });
    await dictar([conQr(1, { qr_total: '210.00' })], HORAS[1]);
    expect((await s.leer('pagos-qr?repartidos=SI')).pagos).toHaveLength(1);
    expect((await s.leer('pagos-qr?con_saldo=SI')).total).toBe(0);
    expect((await s.e.llamar('get', 'contabilidad/pagos-qr', undefined, { usuario: s.ana })).status).toBe(403);
  });

  it('dos alumnos de la misma clase pagan con el mismo QR; con dos totales, no', async () => {
    const [clase] = [await dictar([conQr(0), conQr(1)])];
    expect(await pagoQr()).toMatchObject({ total: '210.00', partes: [{ importe: '210.00' }] });
    expect((await s.confirmar(clase)).status).toBe(200);
    const dos = [
      conQr(0, { referencia_qr: 'X-9', qr_total: '210.00' }),
      conQr(1, { referencia_qr: 'X-9', qr_total: '300.00' }),
    ];
    const mal = await intento(dos, HORAS[1]);
    expect([...error(mal), mal.body.error.index]).toEqual([409, 'QR_TOTAL_DISTINTO', 1]);
  });
});

describe('Lo que se cuenta de un pago ajeno', () => {
  /** Un pago de 250 con 145 por usar, repartido en la clase de otro tutor. */
  const ajeno = () => dictar([conQr(0, { qr_total: '250.00' })], ['09:00', '10:30', 'beto']);
  const sinDetalle = (respuesta: Response, codigo: string, documento: string) => {
    expect(error(respuesta)).toEqual([409, codigo]);
    const { message, error: detalle } = respuesta.body;
    expect(message).toContain('145.00');
    expect(detalle.disponible).toBe('145.00');
    for (const dato of ['total', 'asignado', 'documentos']) expect(detalle).not.toHaveProperty(dato);
    for (const dato of [documento, '105.00', '250.00']) expect(JSON.stringify(respuesta.body)).not.toContain(dato);
  };

  it('a un tutor, solo que ya no alcanza y cuánto queda', async () => {
    const { numero } = await ajeno();
    const pasa = [conQr(1, { qr: '80.00', debe: '25.00' }), conQr(2, { qr: '80.00', debe: '25.00' })];
    sinDetalle(await intento(pasa, HORAS[1]), 'QR_EXCEDE_DISPONIBLE', numero);
    const otroTotal = [conQr(1, { qr: '80.00', debe: '25.00', qr_total: '300.00' })];
    sinDetalle(await intento(otroTotal, HORAS[2]), 'QR_TOTAL_DISTINTO', numero);
  });

  it('a quien vende en caja, lo mismo; a contabilidad, con qué se comparte', async () => {
    const { numero } = await ajeno();
    const [{ id }] = await s.e.sql(
      `INSERT INTO servicios_educativos.paquetes_producto_educativo (nombre_paquete, cantidad_horas_paquete, precio_paquete)
       VALUES ('Cuatro horas', 4, 180) RETURNING id_paquete::text AS id`,
    );
    const venta = { id_estudiante: s.alumnos[1], id_paquete: id, qr: '180.00', referencia_qr: 'HNOS-1' };
    const cajero = await crearUsuario(s.e, ['CAJERO']);
    sinDetalle(await s.conta('paquetes', venta, cajero), 'QR_EXCEDE_DISPONIBLE', numero);
    const completo = await s.conta('paquetes', venta);
    expect(completo.body.error).toMatchObject({ total: '250.00', asignado: '105.00', documentos: [numero] });
    expect(completo.body.message).toContain(numero);
  });
});

describe('Un comprobante sin letras ni números', () => {
  it.each(['--', '.', '# /'])('«%s» no identifica un pago: ni clase, ni paquete, ni recibo', async (referencia_qr) => {
    const NO = [400, 'DATO_INVALIDO'];
    const [a, b] = s.alumnos;
    const clase = await intento([conQr(0, { referencia_qr })], HORAS[0]);
    expect([...error(clase), clase.body.error.field, clase.body.error.index]).toEqual([...NO, 'referencia_qr', 0]);
    const qr = { qr: '10.00', referencia_qr };
    expect(error(await s.conta('paquetes', { id_estudiante: b, minutos: 60, precio: '10.00', ...qr }))).toEqual(NO);
    await s.confirmar(
      await s.declaracion((await s.e.sql(`SELECT id_cita::text AS id FROM servicios_educativos.cita`))[0].id),
    );
    expect(error(await s.conta(`deudas/${a}/cobros`, qr))).toEqual(NO);
    // Si no paga por QR, lo escrito ahí no cuenta.
    expect((await s.conta(`deudas/${a}/cobros`, { efectivo: '10.00', referencia_qr })).status).toBe(201);
  });
});

describe('Declarar a la vez', () => {
  it('dos clases quieren lo que queda del mismo QR y entra una sola', async () => {
    await dictar([conQr(0, { qr_total: '210.00' })]);
    const cerrar: Array<() => Promise<Response>> = [];
    for (const [i, [inicio, fin, tutor]] of (
      [
        ['11:00', '12:30', 'ana'],
        ['12:30', '14:00', 'beto'],
      ] as Hora[]
    ).entries()) {
      await s.dictar([conQr(i + 1)], {
        ...{ inicio, fin, tutor, aula: tutor === 'ana' ? s.aula : s.aula2 },
        soloCerrar: async (accion) => cerrar.push(accion),
      });
    }
    const respuestas = await Promise.all(cerrar.map((accion) => accion()));
    expect(respuestas.map(error).sort()).toEqual([
      [200, undefined],
      [409, 'REFERENCIA_QR_REPETIDA'],
    ]);
    expect(await pagoQr()).toMatchObject({ asignado: '210.00', disponible: '0.00' });
  });

  it('una venta, un recibo y otra venta a la vez tampoco pasan del pago', async () => {
    const [a, b, c] = s.alumnos;
    await s.confirmar(await dictar([{ id: a, debe: '105.00' }]));
    const qr = { efectivo: '0', qr: '100.00', referencia_qr: 'MIX-1', qr_total: '200.00' };
    const vende = (id_estudiante: string) =>
      s.conta('paquetes', { id_estudiante, minutos: 60, precio: '100.00', ...qr }, s.contador2);
    const respuestas = await Promise.all([vende(b), vende(c), s.conta(`deudas/${a}/cobros`, qr)]);
    expect(respuestas.map(({ status }) => status).sort()).toEqual([201, 201, 409]);
    expect(await pagoQr('MIX-1')).toMatchObject({ asignado: '200.00', disponible: '0.00' });
  });

  it('ni con SQL directo la suma pasa del pago', async () => {
    await dictar([conQr(0, { qr_total: '110.00' })]);
    await expect(
      s.e.sql(
        `INSERT INTO contabilidad.pago_qr_parte (referencia, documento, importe) VALUES ('HNOS1', 'RC-2027-0009', 5.01)`,
      ),
    ).rejects.toThrow();
    await expect(s.e.sql(`UPDATE contabilidad.pago_qr SET monto = 100 WHERE referencia = 'HNOS1'`)).rejects.toThrow();
  });
});

describe('Deshacer una parte', () => {
  it('clase, paquete y recibo comparten un pago; anular uno devuelve solo lo suyo', async () => {
    const [a, b] = s.alumnos;
    await s.confirmar(await dictar([{ id: a, debe: '105.00' }]));
    const clase = await dictar([conQr(1, { qr_total: '250.00' })], HORAS[1]);
    const qr = { efectivo: '0', referencia_qr: 'HNOS-1' };
    const paquete = await s.soloVender(b, { ...qr, minutos: 60, precio: '95.00', qr: '95.00' });
    const recibo = await s.contaOk(`deudas/${a}/cobros`, { ...qr, qr: '50.00' });
    expect((await pagoQr()).partes.map(({ tipo }: Fila) => tipo)).toEqual(['DECLARACION', 'PAQUETE', 'RECIBO']);
    await s.contaOk(`recibos/${recibo.id}/anular`, { motivo: 'Era de otro' });
    expect(await pagoQr()).toMatchObject({ total: '250.00', disponible: '50.00', partes: [{}, {}] });
    await s.contaOk(`paquetes/${paquete.id}/retirar`, { motivo: 'Se arrepintió' }, s.contador2);
    expect(await pagoQr()).toMatchObject({ disponible: '145.00', partes: [{ documento: clase.numero }] });

    // Devolver la confirmación no suelta nada: la clase sigue declarada con ese QR.
    await s.confirmar(clase);
    const devuelta = await s.contaOk(`declaraciones/${clase.id}/devolver`, { motivo: 'Revisar' });
    expect(await pagoQr()).toMatchObject({ disponible: '145.00' });
    // Corregida a efectivo, el pago se queda sin documentos y su número vuelve a estar libre.
    await s.contaOk(`declaraciones/${clase.id}/observar`, {
      version_fila: devuelta.version_fila,
      motivo: 'Fue efectivo',
    });
    const cita = await s.e.ok('get', `tutor/citas/${clase.id_cita}`, undefined, { usuario: s.ana });
    await s.e.ok(
      'post',
      `tutor/citas/${clase.id_cita}/corregir`,
      { version: cita.version, alumnos: [{ id: b, falta: false, efectivo: '105.00' }] },
      { usuario: s.ana, clave: clave() },
    );
    expect((await s.e.llamar('get', 'contabilidad/pagos-qr/HNOS-1', undefined, { usuario: s.contador })).status).toBe(
      404,
    );
    await dictar([conQr(2)], HORAS[2]);
  });

  it('repetir el mismo cierre no usa el QR dos veces, y cambiar el importe al corregir respeta lo de otros', async () => {
    const llave = clave();
    const usuario = s.ana;
    const [a] = s.alumnos;
    const cita = (await s.dictar([conQr(0)], {
      soloCerrar: async () => {
        const [{ id }] = await s.e.sql(`SELECT id_cita::text AS id FROM servicios_educativos.cita`);
        return { id };
      },
    })) as Fila;
    const alumnos = [{ falta: false, ...conQr(0, { qr_total: '150.00' }) }];
    const enviar = () =>
      s.e.llamar('post', `tutor/citas/${cita.id}/cerrar`, { version: 2, alumnos }, { usuario, clave: llave });
    expect((await Promise.all([enviar(), enviar()])).map(({ status }) => status)).toEqual([200, 200]);
    expect(await pagoQr()).toMatchObject({ asignado: '105.00', disponible: '45.00' });
    const otro = await crearUsuario(s.e, ['ADMINISTRACION']);
    await s.soloVender(
      s.alumnos[1],
      { minutos: 60, precio: '45.00', efectivo: '0', qr: '45.00', referencia_qr: 'HNOS-1' },
      otro,
    );
    const { id, version_fila } = await s.declaracion(cita.id);
    await s.contaOk(`declaraciones/${id}/observar`, { version_fila, motivo: 'Revisa el total' });
    const { version } = await s.e.ok('get', `tutor/citas/${cita.id}`, undefined, { usuario });
    const corregir = (datos: Fila) =>
      s.e.llamar(
        'post',
        `tutor/citas/${cita.id}/corregir`,
        { version, alumnos: [{ id: a, falta: false, referencia_qr: 'HNOS-1', ...datos }] },
        { usuario, clave: clave() },
      );
    expect(error(await corregir({ qr: '105.00', qr_total: '140.00' }))).toEqual([409, 'QR_TOTAL_DISTINTO']);
    expect((await corregir({ qr: '100.00', debe: '5.00' })).status).toBe(200);
    expect(await pagoQr()).toMatchObject({ asignado: '145.00', disponible: '5.00' });
  });
});
