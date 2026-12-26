import { cuentaPorCodigo, unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { asentar, crearPersonas, fijarHoy, GESTIONES, lineasDe, Personas, recuento, REPORTES } from './comun';

jest.setTimeout(300000);

let e: Entorno;
let quien: Personas;
let gestion: Fila;

beforeAll(async () => {
  fijarHoy('2026-12-31T23:59:30-04:00');
  e = await crearEntorno('gestion_apertura');
  quien = await crearPersonas(e);
});
afterAll(async () => {
  jest.useRealTimers();
  await e?.cerrar();
});

describe('Fechas de la gestión', () => {
  it.each([
    ['no empieza el día 1', '2026-01-02', '2026-12-31', 'fecha_inicio'],
    ['no termina a fin de mes', '2026-01-01', '2026-12-30', 'fecha_inicio'],
    ['dura más de un año', '2026-01-01', '2027-01-31', 'fecha_inicio'],
    ['termina antes de empezar', '2026-05-01', '2026-04-30', 'fecha_fin'],
    ['no existe', '2026-02-30', '2026-12-31', 'fecha_inicio'],
    ['deja fuera el balance de apertura', '2026-06-01', '2026-12-31', 'fecha_inicio'],
  ])('rechaza una que %s', async (_caso, fecha_inicio, fecha_fin, campo) => {
    const antes = await recuento(e);
    const respuesta = await e.llamar('post', GESTIONES, { fecha_inicio, fecha_fin });
    expect([respuesta.status >= 400 && respuesta.status < 500, respuesta.body.error.field]).toEqual([true, campo]);
    expect(await recuento(e)).toEqual(antes);
  });

  it('dos altas a la vez crean una sola, y las fechas se corrigen mientras no haya nada cerrado', async () => {
    const fechas = { fecha_inicio: '2026-01-01', fecha_fin: '2026-12-31' };
    const respuestas = await Promise.all([1, 2, 3].map(() => e.llamar('post', GESTIONES, fechas)));
    expect(respuestas.map((r) => r.status).filter((s) => s === 201)).toHaveLength(1);
    gestion = respuestas.find((r) => r.status === 201)?.body.data;

    const corta = { fecha_inicio: '2026-05-01', fecha_fin: '2026-12-31', version_fila: gestion.version_fila };
    const editada = await e.ok('put', `${GESTIONES}/${gestion.id}`, corta);
    expect(editada.meses.map((m: Fila) => m.codigo)[0]).toBe('2026-05');
    const vieja = await e.llamar('put', `${GESTIONES}/${gestion.id}`, corta);
    expect([vieja.status, vieja.body.error.code]).toEqual([409, 'VERSION_DESACTUALIZADA']);
    gestion = await e.ok('put', `${GESTIONES}/${gestion.id}`, { ...fechas, version_fila: editada.version_fila });

    const salteada = await e.llamar('post', GESTIONES, { fecha_inicio: '2028-01-01', fecha_fin: '2028-12-31' });
    expect(salteada.status).toBe(422);
    expect(salteada.body.message).toMatch(/01\/01\/2027/);
  });
});

describe('La gestión se cierra desde el día siguiente, con la hora de La Paz', () => {
  const terminada = async () => {
    const { puntos } = await e.ok('get', `${GESTIONES}/${gestion.id}/control`);
    return puntos.find((p: Fila) => p.codigo === 'GESTION_SIN_TERMINAR').estado;
  };
  it('a las 23:59 del 31 de diciembre todavía no, aunque en UTC ya sea enero', async () => {
    expect(await terminada()).toBe('PENDIENTE');
    fijarHoy('2027-01-01T00:00:30-04:00');
    expect(await terminada()).toBe('OK');
  });
});

describe('Balance de apertura del primer año', () => {
  const corregir = async (cuerpo: Fila, clave = unico('apertura')) =>
    e.llamar('put', `${GESTIONES}/${gestion.id}/apertura`, cuerpo, { usuario: quien.contador, clave });
  const ver = () => e.ok('get', `${GESTIONES}/${gestion.id}/apertura`);
  let lineas: Fila[];

  it('muestra los saldos ya cargados, cuadrados y editables', async () => {
    const balance = await ver();
    expect(balance).toMatchObject({ fecha: '2026-05-31', cuadra: true, editable: true, definitivo: false });
    const total = (g: string) => Math.round(Number(balance[g].total) * 100);
    expect(total('activo')).toBe(total('pasivo') + total('patrimonio'));
  });

  it('valida cada línea y no guarda nada', async () => {
    lineas = await lineasDe(e, [['1.1.01.001', 500], ['3.1.001', -500]]); // prettier-ignore
    const base = { fecha: '2026-05-31', motivo: 'Corrección', id_transaccion_actual: gestion.apertura.id_transaccion };
    const ingreso = String(await cuentaPorCodigo(e, '4.1.05.001'));
    const antes = await recuento(e);
    const casos: Array<[Fila, number, string]> = [
      [{ ...base, lineas: [lineas[0], { ...lineas[1], haber: '499.99' }] }, 422, 'ASIENTO_NO_CUADRA'],
      [{ ...base, lineas: [lineas[0], { id_cuenta: ingreso, haber: '500' }] }, 422, 'CUENTA_NO_ADMITIDA'],
      [{ ...base, lineas: [lineas[0], { ...lineas[1], haber: '500.001' }] }, 400, 'DATO_INVALIDO'],
      [{ ...base, lineas: [lineas[0], { ...lineas[1], haber: '-500' }] }, 400, 'DATO_INVALIDO'],
      [{ ...base, lineas: [lineas[0], { ...lineas[1], debe: '500', haber: '500' }] }, 400, 'DATO_INVALIDO'],
      [{ ...base, lineas: [lineas[0], { ...lineas[0] }] }, 422, 'CUENTA_REPETIDA'],
      [{ ...base, lineas: [lineas[0], { id_cuenta: '99999999', haber: '500' }] }, 400, 'REFERENCIA_INEXISTENTE'],
      [{ ...base, lineas: [] }, 400, 'DATO_OBLIGATORIO'],
      [{ ...base, lineas, motivo: '' }, 400, 'DATO_OBLIGATORIO'],
      [{ ...base, lineas, fecha: '2027-01-01' }, 422, 'FECHA_FUERA_DE_GESTION'],
      [{ ...base, lineas, id_transaccion_actual: null }, 409, 'VERSION_DESACTUALIZADA'],
    ];
    for (const [cuerpo, estado, code] of casos) {
      const respuesta = await corregir(cuerpo);
      expect([respuesta.status, respuesta.body.error?.code]).toEqual([estado, code]);
    }
    expect(await recuento(e)).toEqual(antes);
  });

  it('la corrección revierte el anterior y deja una sola apertura vigente, aunque la envíen dos a la vez', async () => {
    const cuerpo = {
      fecha: '2026-05-31',
      motivo: 'Corrección',
      id_transaccion_actual: gestion.apertura.id_transaccion,
      lineas,
    };
    const respuestas = await Promise.all([corregir(cuerpo), corregir(cuerpo)]);
    expect(respuestas.map((r) => r.status).sort()).toEqual([200, 409]);
    const balance = await ver();
    expect(balance).toMatchObject({ total_debe: '500.00', cuadra: true });
    const mayo = await e.ok('get', `${REPORTES}/balance-general?fechaCorte=2026-05-31`);
    expect(mayo.activo.total).toBe('500.00');
    const [{ n }] = await e.sql(
      `SELECT count(*)::int AS n FROM contabilidad.asiento_de_gestion WHERE vigente AND clase = 'APERTURA_INICIAL'`,
    );
    expect(n).toBe(1);
  });

  it('con un mes posterior cerrado ya no se edita, y se anula como tal ni por la ruta general', async () => {
    const { apertura, meses } = await e.ok('get', `${GESTIONES}/${gestion.id}`);
    const suelto = await e.llamar('post', `contabilidad/transaccion/${apertura.id_transaccion}/revert`, {
      motivo: 'Anular',
      fecha_transaccion: '2026-05-31',
    });
    expect([suelto.status, suelto.body.error.code]).toEqual([409, 'ASIENTO_DE_GESTION']);
    const cuerpo = { fecha: '2026-05-31', motivo: 'Otra vez', id_transaccion_actual: apertura.id_transaccion, lineas };
    // Enero a abril no dependen del balance de mayo.
    for (const mes of meses.slice(0, 4)) await e.ok('post', `${REPORTES}/periodos/${mes.id}/cerrar`, {});
    expect((await ver()).editable).toBe(true);
    await e.ok('post', `${REPORTES}/periodos/${meses[4].id}/cerrar`, {});
    expect((await ver()).editable).toBe(false);
    const respuesta = await corregir(cuerpo);
    expect([respuesta.status, respuesta.body.error.code]).toEqual([409, 'APERTURA_DEFINITIVA']);
    const { acciones } = await e.ok('get', `${GESTIONES}/${gestion.id}`);
    expect(acciones).toEqual(['AJUSTAR', 'CERRAR']);
  });

  it('avisa de movimientos anteriores al balance', async () => {
    const [{ id_periodo }] = await e.sql(
      `SELECT id_periodo FROM contabilidad.periodo_contable WHERE codigo = '2026-05'`,
    );
    await e.ok(
      'post',
      `${REPORTES}/periodos/${id_periodo}/reabrir`,
      { motivo: 'Prueba' },
      { usuario: quien.direccion },
    );
    await asentar(e, '2026-05-10', [['1.1.01.001', 3], ['4.1.05.001', -3]]); // prettier-ignore
    const { puntos } = await e.ok('get', `${GESTIONES}/${gestion.id}/control`);
    expect(puntos.find((p: Fila) => p.codigo === 'MOVIMIENTOS_ANTERIORES')).toMatchObject({
      estado: 'PENDIENTE',
      nivel: 'ADVIERTE',
      cantidad: 1,
    });
  });
});
