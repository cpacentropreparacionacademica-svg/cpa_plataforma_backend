import { hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';
import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave, LUNES } from '../etapa3/agenda';
import { Cobros, crearCobros, error } from './cobros';

jest.setTimeout(240000);

let s: Cobros;
let cajero: number;
let otroCajero: number;
let catalogo: string;
beforeEach(async () => {
  s = await crearCobros('por_confirmar');
  cajero = await crearUsuario(s.e, ['CAJERO']);
  otroCajero = await crearUsuario(s.e, ['CAJERO']);
  const [{ id }] = await s.e.sql(
    `INSERT INTO servicios_educativos.paquetes_producto_educativo (nombre_paquete, cantidad_horas_paquete, precio_paquete, vigencia_dias)
     VALUES ('Diez horas', 10, 400, 90) RETURNING id_paquete::text AS id`,
  );
  catalogo = id;
});
afterEach(async () => {
  await s?.cuadra().finally(() => s.e.cerrar());
});

const delCatalogo = (datos: Fila = {}) => ({
  ...{ id_estudiante: s.alumnos[0], id_paquete: catalogo, efectivo: '400.00', es_otra: true },
  ...datos,
});
const vende = (usuario: number, datos: Fila = {}) => s.contaOk('paquetes', delCatalogo(datos), usuario);
const ver = (id: string) => s.leer(`paquetes/${id}`);
const enCaja = (usuario: number, ruta: string) => s.e.llamar('get', `caja/${ruta}`, undefined, { usuario });
const libros = async () =>
  (
    await s.e.sql(`SELECT COUNT(*)::int AS n FROM contabilidad.transaccion_movimiento_cuenta
  JOIN contabilidad.transaccion USING (id_transaccion) WHERE fecha_transaccion >= '2026-12-01'`)
  )[0].n;

describe('Vender y confirmar', () => {
  it('hasta que se confirma no hay nada en los libros; después, el pasivo entero', async () => {
    const [a] = s.alumnos;
    const antes = await libros();
    const vendido = await vende(s.administracion, { efectivo: '300.00', debe: '100.00' });
    expect(vendido).toMatchObject({
      ...{ estado: 'POR_CONFIRMAR', numero_asiento: null, disponibles: 600, por_usar: '0.00', confirmado: null },
      acciones: ['RETIRAR'],
    });
    expect(await libros()).toBe(antes);
    // Se ve que quedó debiendo, pero aparte: todavía no lo debe en los libros.
    expect(await s.leer('deudas')).toMatchObject({
      alumnos: [{ id: a, debe: '0.00', saldo: '0.00', debe_por_revisar: '100.00' }],
      libros: { por_cobrar: '0.00', de_alumnos: '0.00', cuadra: true },
    });
    expect((await s.leer('declaraciones')).resumen).toMatchObject({ paquetes_por_confirmar: 1 });
    expect(await s.leer('cobranza')).toMatchObject({ paquetes_por_confirmar: { paquetes: 1, importe: '400.00' } });
    expect((await ver(vendido.id)).acciones).toEqual(['CONFIRMAR', 'OBSERVAR', 'RETIRAR', 'ANULAR']);

    const confirmado = (await s.confirmarPaquete(vendido)).body.data;
    expect(confirmado).toMatchObject({ estado: 'VIGENTE', por_usar: '400.00', confirmado: { fecha_contable: LUNES } });
    expect([await s.saldo(`2.1.06.E${a}`), await s.saldo(`1.1.02.01.E${a}`), await s.saldo('4.1.01.001')]).toEqual([
      ...['400.00', '100.00', '0.00'],
    ]);
    expect(error(await s.confirmarPaquete(confirmado))).toEqual([409, 'TRANSICION_NO_PERMITIDA']);
  });

  it('quien vende no confirma lo suyo, ni saltándose la API; quien lo corrige tampoco', async () => {
    const vendido = await s.soloVender(s.alumnos[0], {}, s.contador);
    expect(vendido.acciones).not.toContain('CONFIRMAR');
    expect(error(await s.confirmarPaquete(vendido, {}, s.contador))).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
    const [{ id_transaccion }] = await s.e.sql(
      `SELECT MIN(id_transaccion) AS id_transaccion FROM contabilidad.transaccion`,
    );
    await expect(
      s.e.sql(
        `INSERT INTO contabilidad.paquete_movimiento (id_paquete_alumno, tipo, minutos, fecha, id_transaccion, id_usuario)
         VALUES ($1, 'CONFIRMACION', 0, $2, $3, $4)`,
        [vendido.id, LUNES, id_transaccion, s.contador],
      ),
    ).rejects.toThrow(/tiene que hacerlo otra persona/);
    const observado = await s.contaOk(
      `paquetes/${vendido.id}/observar`,
      { version_fila: vendido.version_fila, motivo: 'Falta dinero' },
      s.contador2,
    );
    const { version_fila } = observado;
    const tercero = await crearUsuario(s.e, ['CONTADOR']);
    const pago = { version_fila, efectivo: '400.00', debe: '100.00' };
    const corregido = await s.contaOk(`paquetes/${vendido.id}/corregir`, pago, s.contador2);
    expect(corregido).toMatchObject({ estado: 'POR_CONFIRMAR', motivo_observado: null, debe: '100.00' });
    expect(error(await s.confirmarPaquete(corregido, {}, s.contador2))).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
    expect((await s.confirmarPaquete(corregido, {}, tercero)).status).toBe(200);
  });

  it.each([
    ['CAJERO', [201, 403, 403, 403]],
    ['ADMINISTRACION', [201, 200, 403, 403]],
    ['CONTADOR', [201, 200, 403, 409]],
    ['TUTOR_DOCENTE', [403, 403, 403, 403]],
    ['COORDINADOR_ACADEMICO', [403, 403, 403, 403]],
    ['AUDITOR_LECTURA', [403, 200, 403, 403]],
  ])('%s: vender, ver, confirmar y vencer → %j', async (rol, esperado) => {
    const usuario = await crearUsuario(s.e, [rol]);
    const venta = await s.conta('paquetes', delCatalogo(), usuario);
    const { id, version_fila, efectivo, qr } = venta.status === 201 ? venta.body.data : await vende(s.contador2);
    const lista = await s.e.llamar('get', 'contabilidad/paquetes', undefined, { usuario });
    // Al contador lo detiene haberlo vendido; a los demás, su función.
    const confirma = await s.confirmarPaquete({ id, version_fila, efectivo, qr }, {}, usuario);
    const vence = await s.conta('paquetes/vencer', { paquetes: [id] }, usuario);
    expect([venta.status, lista.status, confirma.status, vence.status]).toEqual(esperado);
  });

  it('si no llegó lo vendido no se confirma: se observa, se corrige cómo se pagó y se vuelve a revisar', async () => {
    const vendido = await vende(cajero, { efectivo: '300.00', qr: '100.00', referencia_qr: 'PAQ-1' });
    const corto = await s.confirmarPaquete(vendido, { efectivo_recibido: '290.00' });
    expect([...error(corto), corto.body.error.field]).toEqual([422, 'IMPORTE_NO_COINCIDE', 'efectivo_recibido']);
    expect(error(await s.confirmarPaquete(vendido, { qr_recibido: '0' }))).toEqual([422, 'IMPORTE_NO_COINCIDE']);
    const observar = { version_fila: vendido.version_fila, motivo: 'Faltan Bs 10' };
    const pagar = (datos: Fila, usuario = cajero) => s.conta(`paquetes/${vendido.id}/corregir`, datos, usuario);
    const bien = { efectivo: '290.00', qr: '100.00', referencia_qr: 'PAQ-1', debe: '10.00' };
    expect(error(await pagar({ version_fila: vendido.version_fila, ...bien }))).toEqual([
      409,
      'TRANSICION_NO_PERMITIDA',
    ]);
    const { version_fila } = await s.contaOk(`paquetes/${vendido.id}/observar`, observar);
    // Observado no se puede usar en una clase nueva.
    expect(await ver(vendido.id)).toMatchObject({
      estado: 'OBSERVADO',
      motivo_observado: 'Faltan Bs 10',
      disponibles: 0,
    });
    expect(error(await pagar({ version_fila: version_fila - 1, ...bien }))).toEqual([409, 'VERSION_DESACTUALIZADA']);
    expect(error(await pagar({ version_fila, ...bien, debe: '0' }))).toEqual([422, 'PAGO_NO_CUADRA']);
    // Lo de otra caja responde como lo que no existe.
    expect((await pagar({ version_fila, ...bien }, otroCajero)).status).toBe(404);
    const corregido = (await pagar({ version_fila, ...bien })).body.data;
    expect((await s.confirmarPaquete(corregido)).status).toBe(200);
    expect(await s.saldo(`1.1.02.01.E${s.alumnos[0]}`)).toBe('10.00');
  });

  it('dos confirmaciones a la vez, y la misma dos veces, dejan un solo asiento', async () => {
    const vendido = await vende(s.administracion);
    const antes = await libros();
    const misma = clave();
    const cuerpo = { version_fila: vendido.version_fila, efectivo_recibido: '400.00', qr_recibido: '0' };
    const enviar = (usuario: number, llave: string) =>
      s.e.llamar('post', `contabilidad/paquetes/${vendido.id}/confirmar`, cuerpo, { usuario, clave: llave });
    const respuestas = await Promise.all([
      ...[enviar(s.contador, misma), enviar(s.contador, misma), enviar(s.contador2, clave())],
    ]);
    const bien = respuestas.filter(({ status }) => status === 200).length;
    expect(bien).toBeGreaterThanOrEqual(1);
    expect(respuestas.every(({ status }) => [200, 409].includes(status))).toBe(true);
    expect(await libros()).toBe(antes + 2);
  });

  it('un cajero vende lo del catálogo: ni a medida, ni con otro vencimiento', async () => {
    const lista = await s.leer('paquetes/catalogo', cajero);
    expect(lista).toEqual([
      expect.objectContaining({
        id: catalogo,
        nombre: 'Diez horas',
        minutos: 600,
        precio: '400.00',
        vence: '2027-05-30',
      }),
    ]);
    const medida = { id_estudiante: s.alumnos[0], minutos: 60, precio: '1.00', efectivo: '1.00' };
    expect(error(await s.conta('paquetes', medida, cajero))).toEqual([400, 'DATO_OBLIGATORIO']);
    expect(error(await s.conta('paquetes', delCatalogo({ vence: null }), cajero))).toEqual([422, 'REGLA_NO_CUMPLIDA']);
    expect((await vende(cajero)).vence).toBe('2027-05-30');
  });
});

describe('Lo que puede hacer el alumno mientras tanto', () => {
  it('usa sus horas; la clase espera al paquete y nadie gasta dos veces', async () => {
    const [a] = s.alumnos;
    const vendido = await vende(cajero);
    const clase = await s.dictar([{ id: a, minutos_paquete: 90 }]);
    expect(clase.alumnos[0].paquetes_sin_confirmar).toEqual([
      { id: vendido.id, numero: vendido.numero, estado: 'POR_CONFIRMAR' },
    ]);
    expect(clase.acciones).not.toContain('CONFIRMAR');
    const rechazo = await s.confirmar(clase);
    expect(error(rechazo)).toEqual([409, 'PAQUETE_POR_CONFIRMAR']);
    expect(rechazo.body.error.paquetes).toEqual([vendido.numero]);
    // Tampoco se retira con horas tomadas.
    const retirar = await s.conta(`paquetes/${vendido.id}/retirar`, { motivo: 'Se arrepintió' }, cajero);
    expect(error(retirar)).toEqual([409, 'PAQUETE_USADO']);
    const actual = await ver(vendido.id);
    expect(actual).toMatchObject({ reservados: 90, disponibles: 510 });
    expect((await s.confirmarPaquete(actual)).status).toBe(200);
    expect((await s.confirmar(await s.declaracion(clase.id_cita))).status).toBe(200);
    expect(await s.saldo('4.1.01.001')).toBe('60.00');
  });

  it('dos clases a la vez no se llevan las mismas horas de un paquete sin confirmar', async () => {
    const [a] = s.alumnos;
    await s.soloVender(a, { minutos: 120, precio: '80.00', efectivo: '80.00' });
    const cerrar: Array<() => Promise<never>> = [];
    for (const [tutor, inicio, fin] of [
      ['ana', '10:00', '11:30'],
      ['beto', '11:30', '13:00'],
    ] as const) {
      await s.dictar([{ id: a, minutos_paquete: 90 }], {
        ...{ tutor, inicio, fin, aula: tutor === 'ana' ? s.aula : s.aula2 },
        soloCerrar: async (accion) => cerrar.push(accion as () => Promise<never>),
      });
    }
    expect((await Promise.all(cerrar.map((accion) => accion()))).map(error).sort()).toEqual([
      [200, undefined],
      [422, 'SALDO_PAQUETE_INSUFICIENTE'],
    ]);
  });

  it('observado conserva lo reservado y no admite más; la clase no se asienta antes que el paquete', async () => {
    const [a] = s.alumnos;
    const vendido = await vende(s.administracion);
    const clase = await s.dictar([{ id: a, minutos_paquete: 90 }]);
    const { version_fila } = await ver(vendido.id);
    await s.contaOk(`paquetes/${vendido.id}/observar`, { version_fila, motivo: 'No llegó' });
    const otra = await s.dictar([{ id: a, minutos_paquete: 90 }], {
      ...{ inicio: '17:00', fin: '18:30' },
      soloCerrar: (cerrar) => cerrar(),
    });
    expect(error(otra as never)).toEqual([422, 'SALDO_PAQUETE_INSUFICIENTE']);
    await s.reloj('2027-03-03T09:00:00');
    // Se puede confirmar sin corregir: el dinero apareció.
    const tarde = await s.confirmarPaquete(await ver(vendido.id), { fecha_contable: '2027-03-03' });
    expect(tarde.body.data).toMatchObject({ estado: 'VIGENTE', confirmado: { fecha_contable: '2027-03-03' } });
    const temprano = await s.confirmar(await s.declaracion(clase.id_cita));
    expect([...error(temprano), temprano.body.error.field]).toEqual([422, 'FECHA_INVALIDA', 'fecha_contable']);
    expect((await s.confirmar(clase, { fecha_contable: '2027-03-03', version_fila: clase.version_fila })).status).toBe(
      200,
    );
  });

  it('retirar deshace la venta y suelta el QR; anular sirve antes y después', async () => {
    const qr = { efectivo: '0', qr: '400.00', referencia_qr: 'RET-1' };
    const vendido = await vende(cajero, qr);
    expect((await s.conta(`paquetes/${vendido.id}/retirar`, { motivo: 'Error' }, otroCajero)).status).toBe(404);
    expect(error(await s.conta(`paquetes/${vendido.id}/retirar`, {}, cajero))[0]).toBe(400);
    const retirado = await s.contaOk(`paquetes/${vendido.id}/retirar`, { motivo: 'Era otro alumno' }, cajero);
    expect(retirado).toMatchObject({ estado: 'ANULADO', acciones: [], disponibles: 0 });
    const segundo = await vende(cajero, qr);
    expect(await s.contaOk(`paquetes/${segundo.id}/anular`, { motivo: 'Otra vez' })).toMatchObject({
      estado: 'ANULADO',
    });
    expect(error(await s.conta(`paquetes/${segundo.id}/anular`, { motivo: 'Otra vez' }))).toEqual([
      ...[409, 'TRANSICION_NO_PERMITIDA'],
    ]);
    const tercero = await vende(cajero, qr);
    await s.confirmarPaquete(tercero);
    const retirar = await s.conta(`paquetes/${tercero.id}/retirar`, { motivo: 'Tarde' }, cajero);
    expect(error(retirar)).toEqual([409, 'TRANSICION_NO_PERMITIDA']);
    await s.contaOk(`paquetes/${tercero.id}/anular`, { motivo: 'Se arrepintió' });
    expect(await s.saldo(`2.1.06.E${s.alumnos[0]}`)).toBe('0.00');
  });

  it('el mes no se cierra con paquetes por confirmar sin decir por qué', async () => {
    await vende(s.administracion);
    await s.e.ok('post', 'contabilidad/reportes/periodos', { anio: 2027, mes: 3 }, { usuario: s.contador });
    const [{ id }] = await s.e.sql(
      `SELECT id_periodo AS id FROM contabilidad.periodo_contable WHERE codigo = '2027-03'`,
    );
    const cerrar = (cuerpo: Fila) =>
      s.e.llamar('post', `contabilidad/reportes/periodos/${id}/cerrar`, cuerpo, { usuario: s.contador });
    const { body } = await cerrar({});
    expect(body.error).toMatchObject({ code: 'DECLARACIONES_PENDIENTES', por_confirmar: 0, paquetes_por_confirmar: 1 });
    expect((await cerrar({ motivo_pendientes: 'El banco no respondió' })).status).toBeLessThan(300);
    expect(error(await s.conta('paquetes', delCatalogo(), s.administracion))).toEqual([409, 'PERIODO_CERRADO']);
  });
});

describe('La caja de quien vende', () => {
  const HOY = hoyLaPaz();
  const hoy = (datos: Fila = {}) => ({ fecha: HOY, ...datos });

  it('entra al vender, cada cajero ve lo suyo y su cierre lo cuenta', async () => {
    const vendido = await vende(cajero, hoy({ efectivo: '250.00', qr: '150.00', referencia_qr: 'CJ-1' }));
    await vende(otroCajero, hoy());
    const { data } = (await enCaja(cajero, 'paquetes')).body;
    expect(data).toEqual([
      expect.objectContaining({ id: vendido.id, estado: 'POR_CONFIRMAR', con_horas_tomadas: false }),
    ]);
    expect((await enCaja(otroCajero, `paquetes/${vendido.id}`)).status).toBe(404);
    expect((await enCaja(cajero, `paquetes/${vendido.id}`)).status).toBe(200);
    const movimientos = (await enCaja(cajero, 'movimientos')).body.data;
    expect(movimientos).toEqual([
      expect.objectContaining({
        tipo: 'COBRO',
        id_venta: null,
        id_paquete: vendido.id,
        detalle: expect.stringContaining('PQ-'),
      }),
    ]);
    const [{ efectivo, qr }] = (await enCaja(cajero, `cierres/dia?fecha=${HOY}`)).body.data.cajas;
    expect([Number(efectivo), Number(qr)]).toEqual([250, 150]);
    const cerrada = await s.e.llamar(
      'post',
      'caja/cierres',
      { fecha: HOY, efectivo_contado: 250 },
      { usuario: cajero, clave: clave() },
    );
    expect(cerrada.status).toBe(201);
    expect(Number(cerrada.body.data.efectivo_esperado)).toBe(250);
    // Confirmar no vuelve a sumar en la caja.
    expect((await s.confirmarPaquete(vendido)).status).toBe(200);
    expect((await enCaja(cajero, 'movimientos')).body.data).toHaveLength(1);
    // Anular el mismo día saca el dinero de esa misma caja, y su cierre lo muestra como posterior.
    await s.reloj(`${HOY}T20:00:00`);
    await s.contaOk(`paquetes/${vendido.id}/anular`, { motivo: 'Se arrepintió', fecha: HOY });
    await s.reloj(`${LUNES}T08:00:00`);
    const mios = (await enCaja(cajero, 'movimientos')).body.data;
    expect(mios.map((m: Fila) => [m.tipo, Number(m.total), m.posterior_al_cierre])).toEqual([
      ['ANULACION', -400, true],
      ['COBRO', 400, false],
    ]);
    expect((await enCaja(otroCajero, 'movimientos')).body.data).toHaveLength(1);
  });

  it('corregir deshace lo anotado y anota lo nuevo; quien no tiene caja no deja nada en ninguna', async () => {
    const vendido = await vende(cajero);
    const { version_fila } = vendido;
    await s.contaOk(`paquetes/${vendido.id}/observar`, { version_fila, motivo: 'Eran 350' });
    const pago = { version_fila: (await ver(vendido.id)).version_fila, efectivo: '350.00', debe: '50.00' };
    await s.contaOk(`paquetes/${vendido.id}/corregir`, pago, cajero);
    const mios = (await enCaja(cajero, 'movimientos')).body.data;
    expect(mios.map((m: Fila) => Number(m.efectivo)).sort((x: number, y: number) => x - y)).toEqual([-400, 350, 400]);
    await vende(s.contador);
    expect(await s.e.sql(`SELECT COUNT(DISTINCT id_cajero)::int AS n FROM contabilidad.caja_paquete`)).toEqual([
      { n: 1 },
    ]);
    expect((await ver(vendido.id)).vendido.tienda).toBeTruthy();
  });

  it('si pagan de más y se confirma, entra todo a su caja', async () => {
    const vendido = await vende(cajero, { efectivo: '420.00', queda_a_favor: '20.00' });
    const mios = (await enCaja(cajero, 'movimientos')).body.data;
    expect(mios.map((m: Fila) => Number(m.efectivo))).toEqual([420]);
    expect((await enCaja(cajero, `paquetes/${vendido.id}`)).body.data).toMatchObject({ queda_a_favor: '20.00' });
    expect((await s.confirmarPaquete(vendido)).status).toBe(200);
  });

  it('con varias tiendas hay que decir en cuál', async () => {
    const [{ id }] = await s.e.sql(
      `INSERT INTO infraestructura.tienda (codigo, nombre) VALUES ('T-2', 'Segunda') RETURNING id_tienda::text AS id`,
    );
    expect(error(await s.conta('paquetes', delCatalogo(), cajero))).toEqual([400, 'VARIAS_TIENDAS']);
    expect((await vende(cajero, { id_tienda: id })).vendido.id_tienda).toBe(id);
  });

  it('cerrar la caja mientras se vende: la venta queda dentro o aparece como posterior', async () => {
    const [venta, cierre] = await Promise.all([
      s.conta('paquetes', delCatalogo(hoy()), cajero),
      s.e.llamar('post', 'caja/cierres', { fecha: HOY, efectivo_contado: 400 }, { usuario: cajero, clave: clave() }),
    ]);
    expect(venta.status).toBe(201);
    if (cierre.status !== 201) return;
    const [movimiento] = (await enCaja(cajero, 'movimientos')).body.data;
    expect([Number(cierre.body.data.efectivo_esperado), movimiento.posterior_al_cierre]).toEqual([400, false]);
  });
});
