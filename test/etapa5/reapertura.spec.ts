import { descuadres } from '../etapa1/cuadre';
import { cuentaPorCodigo, unico } from '../etapa1/datos';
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
  Personas,
  recuento,
  REPORTES,
  reportes,
  solicitudDeCierre,
} from './comun';

jest.setTimeout(300000);

let e: Entorno;
let quien: Personas;
let gestion: Fila;
const ruta = (accion: string) => `${GESTIONES}/${gestion.id}/${accion}`;
const post = (accion: string, cuerpo: unknown, usuario: number, clave = unico(accion)) =>
  e.llamar('post', ruta(accion), cuerpo, { usuario, clave });

beforeAll(async () => {
  fijarHoy('2027-01-15T10:00:00-04:00');
  e = await crearEntorno('gestion_reapertura');
  quien = await crearPersonas(e);
  gestion = await e.ok('post', GESTIONES, await e.ok('get', `${GESTIONES}/sugerida`), { usuario: quien.contador });
  await asentar(e, '2026-06-10', [['1.1.01.001', 1000.55], ['4.1.05.001', -1000.55]]); // prettier-ignore
  await asentar(e, '2026-12-10', [['5.2.001', 300.2], ['1.1.01.001', -300.2]]); // prettier-ignore
  await cerrarMeses(e, gestion, quien.contador);
  await confirmarControl(e, gestion, quien.contador);
});
afterAll(async () => {
  jest.useRealTimers();
  await e?.cerrar();
});

describe('Cierres y asientos a la vez', () => {
  it('sin clave, sin vista previa o con una vieja, no cierra', async () => {
    const cuerpo = await solicitudDeCierre(e, gestion);
    const sinClave = await e.llamar('post', ruta('cerrar'), cuerpo, { usuario: quien.contador });
    expect([sinClave.status, sinClave.body.error.code]).toEqual([400, 'DATO_OBLIGATORIO']);
    const sinHuella = await post('cerrar', {}, quien.contador);
    expect([sinHuella.status, sinHuella.body.error.field]).toEqual([400, 'huella']);

    // Aunque el saldo final sea el mismo: entró algo que nadie revisó.
    const id = await asentar(e, '2026-12-20', [['1.1.01.001', 5], ['4.1.05.001', -5]]); // prettier-ignore
    await e.ok('post', `contabilidad/transaccion/${id}/revert`, { motivo: 'Error', fecha_transaccion: '2026-12-20' });
    const vieja = await post('cerrar', cuerpo, quien.contador);
    expect([vieja.status, vieja.body.error.code]).toEqual([409, 'VISTA_PREVIA_DESACTUALIZADA']);
    expect(vieja.body.error.huella).toMatch(/^[0-9a-f]{64}$/);
  });

  it('un asiento a medias en diciembre: el cierre lo espera y avisa que cambió', async () => {
    const cuerpo = await solicitudDeCierre(e, gestion);
    const antes = await recuento(e);
    const [caja, ingreso] = [await cuentaPorCodigo(e, '1.1.01.001'), await cuentaPorCodigo(e, '4.1.05.001')];
    const enCurso = e.db.createQueryRunner();
    await enCurso.connect();
    await enCurso.startTransaction();
    const [{ id }] = await enCurso.query(
      `INSERT INTO contabilidad.transaccion (fecha_transaccion, tipo_transaccion, glosa) VALUES ('2026-12-30', 'GENERAL', 'En curso')
       RETURNING id_transaccion AS id`,
    );
    const cierre = post('cerrar', cuerpo, quien.contador);
    let terminado = false;
    void cierre.then(() => (terminado = true));
    await new Promise((seguir) => setTimeout(seguir, 600));
    expect(terminado).toBe(false);
    await enCurso.query(
      `INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber) VALUES ($1, $2, 7, 0), ($1, $3, 0, 7)`,
      [id, caja, ingreso],
    );
    await enCurso.commitTransaction();
    await enCurso.release();
    const respuesta = await cierre;
    expect([respuesta.status, respuesta.body.error.code]).toEqual([409, 'VISTA_PREVIA_DESACTUALIZADA']);
    expect(await recuento(e)).toEqual({ ...antes, asientos: antes.asientos + 1, movimientos: antes.movimientos + 2 });
  });

  it('un corte a mitad del cierre no deja nada, y la misma clave sirve para reintentar', async () => {
    const cuerpo = await solicitudDeCierre(e, gestion);
    const antes = await recuento(e);
    const clave = unico('corte');
    // El fallo ocurre al escribir el último asiento del paquete.
    await e.sql(`CREATE FUNCTION public.fallar() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.clase = 'TRASLADO' THEN PERFORM pg_terminate_backend(pg_backend_pid()); END IF; RETURN NEW; END $$`);
    await e.sql(
      `CREATE TRIGGER aa_fallar BEFORE INSERT ON contabilidad.asiento_de_gestion FOR EACH ROW EXECUTE FUNCTION public.fallar()`,
    );
    const cortado = await post('cerrar', cuerpo, quien.contador, clave);
    expect(cortado.status).toBeGreaterThanOrEqual(500);
    await e.sql(`DROP FUNCTION public.fallar() CASCADE`);
    expect(await recuento(e)).toEqual(antes);
    expect((await e.ok('get', `${GESTIONES}/${gestion.id}`)).estado).toBe('ABIERTA');

    // Dos personas, un doble clic y asientos que siguen llegando: un solo cierre.
    const tardios = Array.from(
      { length: 4 },
      () =>
      asentar(e, '2027-01-10', [['1.1.01.001', 1], ['4.1.05.001', -1]]), // prettier-ignore
    );
    const respuestas = await Promise.all([
      post('cerrar', cuerpo, quien.contador, clave),
      post('cerrar', cuerpo, quien.contador, clave),
      post('cerrar', cuerpo, quien.contador),
      post('cerrar', cuerpo, quien.direccion),
    ]);
    await Promise.all(tardios);
    const buenas = respuestas.filter((r) => r.status === 201);
    const malas = respuestas.filter((r) => r.status !== 201);
    expect(new Set(buenas.map((r) => r.body.data.id)).size).toBe(1);
    for (const mala of malas) expect(['GESTION_CERRADA', 'REINTENTAR']).toContain(mala.body.error.code);
    expect(await e.sql(`SELECT count(*)::int AS n FROM contabilidad.cierre_gestion`)).toEqual([{ n: 1 }]);
    expect(await recuento(e)).toEqual({
      asientos: antes.asientos + 4 + tardios.length,
      movimientos: expect.any(Number),
      cierres: 1,
      gestiones: 2,
      cerrados: 12,
    });
    expect(await descuadres(e)).toEqual({});
  });
});

describe('Reabrir y volver a cerrar', () => {
  it('exige motivo y otra persona', async () => {
    const [{ cerrado_por }] = await e.sql(`SELECT cerrado_por FROM contabilidad.cierre_gestion`);
    const otra = Number(cerrado_por) === quien.contador ? quien.direccion : quien.contador;
    const sinMotivo = await post('reabrir', {}, otra);
    expect([sinMotivo.status, sinMotivo.body.error.field]).toEqual([400, 'motivo']);
    const mismo = await post('reabrir', { motivo: 'Lo cerré yo' }, Number(cerrado_por));
    expect([mismo.status, mismo.body.error.code]).toEqual([403, 'SEPARACION_DE_FUNCIONES']);
  });

  it('revierte el paquete completo, no borra nada y permite corregir y cerrar otra vez', async () => {
    const [{ cerrado_por }] = await e.sql(`SELECT cerrado_por FROM contabilidad.cierre_gestion`);
    const [cerro, otra] =
      Number(cerrado_por) === quien.contador ? [quien.contador, quien.direccion] : [quien.direccion, quien.contador];
    const antes = await recuento(e);
    const reporte = await reportes(e, '2026-01-01', '2026-12-31');

    const dobles = await Promise.all(
      [1, 2].map(() => post('reabrir', { motivo: 'Faltó un gasto' }, otra, 'reabrir-una-vez')),
    );
    expect(dobles.map((r) => r.status)).toEqual([201, 201]);
    const { cierre, gestion: reabierta } = dobles[0].body.data;
    expect(dobles[1].body.data.cierre.id).toBe(cierre.id);
    expect(reabierta).toMatchObject({ estado: 'REABIERTA', cierre: null });
    expect(reabierta.meses[11].estado).toBe('REABIERTO');
    expect(cierre).toMatchObject({ estado: 'REVERTIDO', motivo_reapertura: 'Faltó un gasto' });
    expect(cierre.asientos).toHaveLength(4);
    for (const asiento of cierre.asientos) expect(asiento.numero_reverso).toMatch(/^AS-202[67]-\d{4}$/);
    expect((await recuento(e)).asientos).toBe(antes.asientos + 4);

    // Con el paquete revertido, los reportes son los mismos y la gestión siguiente queda sin apertura.
    expect(await reportes(e, '2026-01-01', '2026-12-31')).toEqual(reporte);
    const siguiente = (await e.ok('get', GESTIONES)).find((g: Fila) => g.codigo === '2027');
    expect(siguiente).toMatchObject({ estado: 'ABIERTA', apertura: null });
    const otraVez = await post('reabrir', { motivo: 'De nuevo' }, otra);
    expect([otraVez.status, otraVez.body.error.code]).toEqual([409, 'GESTION_NO_CERRADA']);

    await asentar(e, '2026-12-31', [['5.2.001', 55.5], ['1.1.01.001', -55.5]], 'El gasto que faltaba'); // prettier-ignore
    const control = await e.ok('get', ruta('control'));
    expect(control.puede_cerrar).toBe(false);
    await confirmarControl(e, gestion, cerro);
    const segundo = await cerrar(e, gestion, cerro);
    expect(segundo).toMatchObject({ numero: 'CG-2026-0002', estado: 'VIGENTE' });
    expect(Number(segundo.resultado)).toBeCloseTo(Number(cierre.resultado) - 55.5, 2);

    const vigentes = await e.sql(
      `SELECT clase, count(*)::int AS n FROM contabilidad.asiento_de_gestion WHERE vigente AND id_cierre IS NOT NULL GROUP BY 1 ORDER BY 1`,
    );
    expect(vigentes).toEqual(
      ['APERTURA', 'CIERRE_BALANCE', 'CIERRE_RESULTADOS', 'TRASLADO'].map((clase) => ({ clase, n: 1 })),
    );
    expect(await e.ok('get', ruta('cierres'))).toHaveLength(2);
    expect(await descuadres(e)).toEqual({});
    const enero = await e.ok('get', `${REPORTES}/balance-general?fechaCorte=2027-01-31`);
    expect(enero.ecuacionContable.cuadrado).toBe(true);
    expect(enero.patrimonio.resultadosAnteriores).toBe('0.00');
  });

  it('no se reabre un año si el siguiente ya está cerrado, y un año sin utilidad ni pérdida también se cierra', async () => {
    fijarHoy('2028-01-10T10:00:00-04:00');
    const gestiones = await e.ok('get', GESTIONES);
    const siguiente = gestiones.find((g: Fila) => g.codigo === '2027');
    await asentar(e, '2027-03-10', [['5.2.001', 4], ['1.1.01.001', -4]]); // prettier-ignore
    await cerrarMeses(e, siguiente, quien.contador);
    await confirmarControl(e, siguiente, quien.contador);
    const cierre = await cerrar(e, siguiente, quien.contador);
    expect(cierre).toMatchObject({ tipo: 'SIN_RESULTADO', resultado: '0.00', trasladado: '0.00' });
    expect(cierre.asientos.map((a: Fila) => a.clase)).toEqual(['CIERRE_RESULTADOS', 'CIERRE_BALANCE', 'APERTURA']);

    const [{ cerrado_por }] = await e.sql(
      `SELECT cerrado_por FROM contabilidad.cierre_gestion WHERE numero = 'CG-2026-0002'`,
    );
    const otra = Number(cerrado_por) === quien.contador ? quien.direccion : quien.contador;
    const antes = await recuento(e);
    const respuesta = await post('reabrir', { motivo: 'Tarde para esto' }, otra);
    expect([respuesta.status, respuesta.body.error.code]).toEqual([409, 'GESTION_POSTERIOR_CERRADA']);
    expect(await recuento(e)).toEqual(antes);
  });
});
