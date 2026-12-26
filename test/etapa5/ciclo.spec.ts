import * as XLSX from 'xlsx';
import { descuadres } from '../etapa1/cuadre';
import { crearEscuela, crearEstudiante, crearLote, crearProducto, unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import {
  asentar,
  ASIENTO,
  cerrar,
  cerrarMeses,
  confirmarControl,
  crearPersonas,
  fijarHoy,
  GESTIONES,
  lineasDe,
  Personas,
  recuento,
  REPORTES,
  reportes,
} from './comun';

jest.setTimeout(300000);

let e: Entorno;
let quien: Personas;
let g2026: Fila;
let g2027: Fila;
let original: Fila[];

const ASIENTO_UNO = `SELECT to_jsonb(t) AS cabecera, (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id_movimiento)
    FROM contabilidad.transaccion_movimiento_cuenta m WHERE m.id_transaccion = t.id_transaccion) AS lineas
  FROM contabilidad.transaccion t WHERE t.sub_tipo_transaccion LIKE 'BALANCE_APERTURA%' ORDER BY t.id_transaccion LIMIT 1`;

/** Ventas, clases, sueldos, deuda, inventario y ajustes repartidos en el año. */
async function operar(anio: number, meses: number[], factor: number): Promise<void> {
  const escuela = await crearEscuela(e);
  const bien = await crearProducto(e);
  await crearLote(e, bien, 200, 5, `${anio}-${String(meses[0]).padStart(2, '0')}-01`);
  const { empleado } = await e.ok('post', 'administracion/empleado/registrar', {
    persona: { nombres: unico('Empleado'), apellidos: 'Prueba' },
    empleado: { fecha_ingreso: `${anio}-01-05` },
  });
  for (const mes of meses) {
    const fecha = (dia: number) => `${anio}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
    await e.ok('post', 'contabilidad/venta-producto/registrar', {
      fecha: fecha(28),
      monto_efectivo: 12.35 * factor,
      items: [{ id_bien: bien, cantidad: 1, precio_unitario: 12.35 * factor }],
    });
    await e.ok('post', 'contabilidad/venta-clase/registrar-batch', {
      fecha: fecha(28),
      items: [
        {
          hora_ingreso: '19:00',
          hora_salida: '20:30',
          id_estudiante: await crearEstudiante(e),
          id_tutor: escuela.id_tutor,
          id_aula: escuela.id_aula,
          id_materia_tree: escuela.id_materia_tree,
          motivo_clase: 'REFORZAMIENTO',
          precio_unitario: 333.33 * factor,
          efectivo: 133.33 * factor,
          cxc: 200 * factor,
        },
      ],
    });
    await e.ok('post', 'administracion/empleado-registro-pago/registrar', {
      id_empleado: empleado.id_empleado,
      fecha_pago: fecha(28),
      medio_pago: 'EFECTIVO',
      haber_basico_pagado: 101.01,
    });
  }
  const ultimo = `${anio}-12-15`;
  await asentar(e, ultimo, [['1.1.01.001', 5000], ['2.2.01.001', -5000]], 'Préstamo recibido'); // prettier-ignore
  await asentar(e, ultimo, [['2.2.01.001', 750.1], ['1.1.01.001', -750.1]], 'Cuota del préstamo'); // prettier-ignore
}

beforeAll(async () => {
  fijarHoy('2027-01-15T10:00:00-04:00');
  e = await crearEntorno('gestion_ciclo');
  quien = await crearPersonas(e);
  original = await e.sql(ASIENTO_UNO);
});
afterAll(async () => {
  jest.useRealTimers();
  await e?.cerrar();
});

describe('Primer año, desde la apertura de mayo', () => {
  it('propone las fechas del balance ya cargado y lo adopta sin tocarlo', async () => {
    const antes = await recuento(e);
    const sugerida = await e.ok('get', `${GESTIONES}/sugerida`);
    expect(sugerida).toMatchObject({ fecha_inicio: '2026-01-01', fecha_fin: '2026-12-31', primera: true });
    g2026 = await e.ok('post', GESTIONES, sugerida, { usuario: quien.contador });
    expect(g2026).toMatchObject({ codigo: '2026', estado: 'ABIERTA', meses_cerrados: 0 });
    expect(g2026.meses).toHaveLength(12);
    expect(g2026.apertura).toMatchObject({ numero: 'AS-2026-0001', fecha: '2026-05-31', clase: 'APERTURA_INICIAL' });
    expect(await e.sql(ASIENTO_UNO)).toEqual(original);
    expect(await recuento(e)).toEqual({ ...antes, gestiones: 1 });
  });

  it('numera los asientos sin huecos y sin cambiar los emitidos', async () => {
    await operar(2026, [6, 7, 9, 12], 3);
    const numeros = await e.sql(`SELECT n.numero FROM contabilidad.asiento_numero n ORDER BY n.numero`);
    expect(numeros.map((fila) => fila.numero)).toEqual(
      numeros.map((_, i) => `AS-2026-${String(i + 1).padStart(4, '0')}`),
    );
    const [{ sin }] = await e.sql(`SELECT count(*)::int AS sin FROM contabilidad.transaccion t
      WHERE NOT EXISTS (SELECT 1 FROM contabilidad.asiento_numero n WHERE n.id_transaccion = t.id_transaccion)`);
    expect(sin).toBe(0);
  });

  it('los meses se cierran en orden', async () => {
    const { meses } = await e.ok('get', `${GESTIONES}/${g2026.id}`);
    const salteado = await e.llamar('post', `${REPORTES}/periodos/${meses[4].id}/cerrar`, {});
    expect([salteado.status, salteado.body.error.code]).toEqual([409, 'MESES_EN_ORDEN']);
    expect(salteado.body.message).toMatch(/2026-01/);
  });

  it('registra ajustes con fecha del último día y no deja cerrar con puntos pendientes', async () => {
    const ajuste = await e.ok(
      'post',
      `${GESTIONES}/${g2026.id}/ajustes`,
      { glosa: 'Ajuste del contador', lineas: await lineasDe(e, [['5.2.002', 80.4], ['2.1.04.001', -80.4]]) }, // prettier-ignore
      { usuario: quien.contador, clave: unico('ajuste') },
    );
    expect(ajuste).toMatchObject({ fecha: '2026-12-31', importe: '80.40', anulado: false });
    const previa = await e.ok('get', `${GESTIONES}/${g2026.id}/previa`);
    const pendientes = previa.control.puntos.filter((p: Fila) => p.nivel === 'BLOQUEA' && p.estado === 'PENDIENTE');
    expect(pendientes.map((p: Fila) => p.codigo)).toEqual([
      'MESES_ABIERTOS',
      'SALDOS_APERTURA',
      'INVENTARIO_FISICO',
      'DEPRECIACION',
      'SUELDOS',
      'IMPUESTOS',
    ]);
    const intento = await e.llamar(
      'post',
      `${GESTIONES}/${g2026.id}/cerrar`,
      { huella: previa.huella },
      { usuario: quien.contador, clave: unico('cerrar') },
    );
    expect([intento.status, intento.body.error.code]).toEqual([409, 'CONTROL_PENDIENTE']);
    expect(intento.body.error.puntos.length).toBeGreaterThanOrEqual(6);
  });

  it('la vista previa no escribe nada y anticipa asientos cuadrados', async () => {
    await cerrarMeses(e, g2026, quien.contador);
    await confirmarControl(e, g2026, quien.contador);
    const antes = await recuento(e);
    const previa = await e.ok('get', `${GESTIONES}/${g2026.id}/previa`);
    expect(await recuento(e)).toEqual(antes);
    expect(previa.asientos.map((a: Fila) => [a.clase, a.fecha])).toEqual([
      ['CIERRE_RESULTADOS', '2026-12-31'],
      ['CIERRE_BALANCE', '2026-12-31'],
      ['APERTURA', '2027-01-01'],
      ['TRASLADO', '2027-01-01'],
    ]);
    for (const asiento of previa.asientos) {
      const centimos = (campo: string) =>
        asiento.lineas.reduce((suma: number, linea: Fila) => suma + Math.round(Number(linea[campo]) * 100), 0);
      expect([asiento.clase, centimos('debe')]).toEqual([asiento.clase, centimos('haber')]);
    }
    expect(previa.control.puede_cerrar).toBe(true);
    expect(previa.siguiente).toMatchObject({ codigo: '2027', existe: false });
  });

  it('cierra, y los reportes del año quedan idénticos al centavo', async () => {
    const antes = await reportes(e, '2026-01-01', '2026-12-31');
    const provisional = await e.ok('get', `${GESTIONES}/${g2026.id}/balance-cierre`);
    expect(provisional).toMatchObject({ definitivo: false, cuadra: true });

    const cierre = await cerrar(e, g2026, quien.contador);
    expect(cierre).toMatchObject({ numero: 'CG-2026-0001', estado: 'VIGENTE', tipo: 'UTILIDAD' });
    expect(cierre.resultado).toBe(antes.resultados.resultado.valor);
    expect(cierre.asientos.map((a: Fila) => a.numero.slice(0, 7))).toEqual([
      'AS-2026',
      'AS-2026',
      'AS-2027',
      'AS-2027',
    ]);

    expect(await reportes(e, '2026-01-01', '2026-12-31')).toEqual(antes);
    expect(await descuadres(e)).toEqual({});

    const definitivo = await e.ok('get', `${GESTIONES}/${g2026.id}/balance-cierre`);
    expect(definitivo).toMatchObject({ definitivo: true, cierre: 'CG-2026-0001', total_debe: provisional.total_debe });
    for (const grupo of ['activo', 'pasivo', 'patrimonio']) expect(definitivo[grupo]).toEqual(provisional[grupo]);
    // El balance de cierre es el mismo que imprime el reporte, con el resultado ya en su cuenta.
    expect(definitivo.activo.total).toBe(antes.balance.activo.total);
    expect(definitivo.patrimonio.total).toBe(antes.balance.patrimonio.total);
  });

  it('la apertura de 2027 es el cierre de 2026, y el resultado pasa a acumulados al abrir', async () => {
    const gestiones = await e.ok('get', GESTIONES);
    g2027 = gestiones.find((g: Fila) => g.codigo === '2027');
    expect(g2027).toMatchObject({ estado: 'ABIERTA', fecha_inicio: '2027-01-01', fecha_fin: '2027-12-31' });
    const cierre = await e.ok('get', `${GESTIONES}/${g2026.id}/balance-cierre`);
    const apertura = await e.ok('get', `${GESTIONES}/${g2027.id}/apertura`);
    expect(apertura).toMatchObject({ definitivo: true, editable: false, cuadra: true });
    for (const grupo of ['activo', 'pasivo', 'patrimonio']) expect(apertura[grupo]).toEqual(cierre[grupo]);

    const enero = await e.ok('get', `${REPORTES}/balance-general?fechaCorte=2027-01-01`);
    const saldo = (codigo: string) => enero.patrimonio.lineas.find((l: Fila) => l.codigo === codigo)?.saldo;
    expect(saldo('3.5.001')).toBeUndefined();
    expect(saldo('3.4.001')).toBeDefined();
    expect(enero.patrimonio).toMatchObject({ resultadoEjercicio: '0.00', resultadosAnteriores: '0.00' });
    expect(enero.activo.total).toBe(cierre.activo.total);
    expect(enero.ecuacionContable.cuadrado).toBe(true);
  });

  it('el libro diario muestra los asientos de cierre con su número y su clase', async () => {
    const con = await e.ok('get', `${REPORTES}/libro-diario?idGestion=${g2026.id}&pageSize=200`);
    const clases = con.items.map((a: Fila) => a.clase).filter(Boolean);
    expect(clases.sort()).toEqual(['AJUSTE', 'APERTURA_INICIAL', 'CIERRE_BALANCE', 'CIERRE_RESULTADOS']);
    expect(con.items.every((a: Fila) => /^AS-2026-\d{4}$/.test(a.numero))).toBe(true);
    expect(con.resumen.cuadrado).toBe(true);
  });

  it('exporta los balances a Excel', async () => {
    for (const ruta of ['apertura', 'balance-cierre']) {
      const respuesta = await e
        .llamar('get', `${GESTIONES}/${g2026.id}/${ruta}/exportar`)
        .then((r) => r, (error) => error); // prettier-ignore
      expect(respuesta.status).toBe(200);
      expect(respuesta.headers['content-disposition']).toMatch(/balance-de-(apertura|cierre)-2026\.xlsx/);
      expect(respuesta.headers['cache-control']).toBe('no-store');
      expect(respuesta.headers['content-type']).toMatch(/spreadsheetml/);
    }
    const { BalancesService } = await import('../../src/modules/contabilidad/gestion/balances.service');
    const { archivo } = await e.app.get(BalancesService).exportar(g2026.id, 'cierre');
    const filas = XLSX.utils.sheet_to_json<unknown[]>(XLSX.read(archivo).Sheets.Balance, { header: 1 });
    const balance = await e.ok('get', `${GESTIONES}/${g2026.id}/balance-cierre`);
    expect(filas[filas.length - 1]).toEqual([
      undefined,
      'Sumas iguales',
      Number(balance.total_debe),
      Number(balance.total_haber),
    ]);
  });
});

describe('Lo que ya no se puede hacer en un año cerrado', () => {
  it('ni asientos, ni meses, ni anular el paquete por partes, ni aperturas a mano', async () => {
    const cuerpo = {
      transaccion: { tipo_transaccion: 'GENERAL', fecha_transaccion: '2026-12-31', glosa: 'Tarde' },
      movimientos: (await lineasDe(e, [['1.1.01.001', 1], ['4.1.05.001', -1]])).map((l) => ({ debe: 0, haber: 0, ...l })), // prettier-ignore
    };
    const { asientos } = (await e.ok('get', `${GESTIONES}/${g2026.id}/cierres`))[0];
    const { meses } = await e.ok('get', `${GESTIONES}/${g2026.id}`);
    const diciembre = `${REPORTES}/periodos/${meses[11].id}/reabrir`;
    const aMano = { ...cuerpo, transaccion: { ...cuerpo.transaccion, fecha_transaccion: '2027-01-02' } };
    const casos: Array<[string, unknown, string]> = [
      [ASIENTO, cuerpo, 'PERIODO_CERRADO'],
      [diciembre, { motivo: 'Quiero corregir' }, 'GESTION_CERRADA'],
      [`${GESTIONES}/${g2026.id}/ajustes`, { glosa: 'Tarde', lineas: cuerpo.movimientos }, 'GESTION_CERRADA'],
      ...asientos.map((a: Fila) => [
        `contabilidad/transaccion/${a.id_transaccion}/revert`,
        { motivo: 'Anular suelto', fecha_transaccion: '2027-01-05' },
        'ASIENTO_DE_GESTION',
      ]),
      ...['BALANCE_APERTURA', 'CIERRE_RESULTADOS', 'APERTURA_GESTION'].map((sub): [string, unknown, string] => [
        ASIENTO,
        { ...aMano, transaccion: { ...aMano.transaccion, sub_tipo_transaccion: sub } },
        'ASIENTO_DE_GESTION',
      ]),
    ];
    const antes = await recuento(e);
    for (const [ruta, datos, code] of casos) {
      const respuesta = await e.llamar('post', ruta, datos, { usuario: quien.direccion, clave: unico('caso') });
      expect([ruta, respuesta.status, respuesta.body.error?.code]).toEqual([ruta, 409, code]);
    }
    expect(await recuento(e)).toEqual(antes);
  });

  it('ni con SQL directo entra algo en el mes cerrado o se altera el cierre', async () => {
    const intentos: Array<[string, RegExp]> = [
      [`UPDATE contabilidad.cierre_gestion SET ingresos = 1`, /no se edita ni se borra/],
      [`DELETE FROM contabilidad.asiento_de_gestion`, /no se edita ni se borra/],
      [`UPDATE contabilidad.gestion_contable SET estado = 'REABIERTA' WHERE anio = 2026`, /quedaría incompleto/],
      [`DELETE FROM contabilidad.gestion_contable`, /no se borra/],
      [
        `SELECT contabilidad.fn_iniciar_motor_gestion('PAQUETE');
         INSERT INTO contabilidad.transaccion (fecha_transaccion, tipo_transaccion, glosa) VALUES ('2026-12-31', 'GENERAL', 'colado')`,
        /no pertenece al cierre/,
      ],
    ];
    for (const [sql, motivo] of intentos) await expect(e.sql(sql)).rejects.toThrow(motivo);
  });
});

describe('Segundo año, con pérdida', () => {
  it('cierra con pérdida y el acumulado baja', async () => {
    fijarHoy('2028-02-01T10:00:00-04:00');
    await operar(2027, [2, 8], 0.01);
    await asentar(e, '2027-12-20', [['5.2.001', 4000.07], ['1.1.01.001', -4000.07]], 'Gasto grande'); // prettier-ignore
    await cerrarMeses(e, g2027, quien.contador);
    await confirmarControl(e, g2027, quien.contador);
    const de2026 = await reportes(e, '2026-01-01', '2026-12-31');
    const antes = await reportes(e, '2027-01-01', '2027-12-31');
    expect(antes.resultados.resultado.tipo).toBe('PERDIDA');
    expect(antes.balance.patrimonio.resultadoEjercicio).toBe(antes.resultados.resultado.valor);

    const cierre = await cerrar(e, g2027, quien.contador);
    expect(cierre).toMatchObject({
      numero: 'CG-2027-0001',
      tipo: 'PERDIDA',
      resultado: antes.resultados.resultado.valor,
    });
    expect(cierre.trasladado).toBe(cierre.resultado);
    expect(await reportes(e, '2027-01-01', '2027-12-31')).toEqual(antes);
    expect(await reportes(e, '2026-01-01', '2026-12-31')).toEqual(de2026);
    expect(await descuadres(e)).toEqual({});

    const enero = await e.ok('get', `${REPORTES}/balance-general?fechaCorte=2028-01-01`);
    const saldo = (b: Fila, codigo: string) =>
      Math.round(Number(b.patrimonio.lineas.find((l: Fila) => l.codigo === codigo)?.saldo ?? 0) * 100);
    expect(saldo(enero, '3.4.001')).toBe(saldo(antes.balance, '3.4.001') + Math.round(Number(cierre.resultado) * 100));
    expect(enero.ecuacionContable.cuadrado).toBe(true);
  });

  it('un rango que cruza dos años sigue cuadrando', async () => {
    const cruzado = await e.ok(
      'get',
      `${REPORTES}/balance-comprobacion?desde=2026-11-01&hasta=2027-03-31&pageSize=200`,
    );
    const { resumen } = cruzado;
    expect(resumen.cuadrado).toBe(true);
    expect(resumen.inicialDeudor).toBe(resumen.inicialAcreedor);
    expect(resumen.finalDeudor).toBe(resumen.finalAcreedor);
  });

  it('el tablero externo no recibe los asientos de cierre', async () => {
    const respuesta = await e.llamar(
      'get',
      'reporteria/contabilidad/powerbi-movimientos?desde=2026-01-01&hasta=2028-01-31&fechaCorte=2028-01-31',
    );
    const subtipos = respuesta.body.movimientos.map((m: Fila) => m.sub_tipo_transaccion);
    expect(subtipos.length).toBeGreaterThan(20);
    expect(subtipos.filter((s: string) => /^(CIERRE_|TRASLADO|APERTURA_GESTION)/.test(s ?? ''))).toEqual([]);
  });
});
