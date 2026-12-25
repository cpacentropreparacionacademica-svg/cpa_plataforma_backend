import { crearEntorno, Entorno, Fila } from './entorno';
import { cuentaPorCodigo, netosPorCuenta, unico } from './datos';

jest.setTimeout(180000);

const ASIENTO = 'contabilidad/transaccion/con-movimientos';
const PERIODOS = 'contabilidad/reportes/periodos';
let e: Entorno;
let caja: number;
let ingreso: number;

beforeAll(async () => {
  e = await crearEntorno('contabilidad');
  caja = await cuentaPorCodigo(e, '1.1.01.001');
  ingreso = await cuentaPorCodigo(e, '4.1.05.001');
});
afterAll(async () => e?.cerrar());

const asiento = (fecha: string, importe: number, cuentas = [caja, ingreso]) => ({
  transaccion: { tipo_transaccion: 'GENERAL', fecha_transaccion: fecha, glosa: 'Asiento de prueba' },
  movimientos: [
    { id_cuenta: cuentas[0], debe: importe, haber: 0 },
    { id_cuenta: cuentas[1], debe: 0, haber: importe },
  ],
});

async function periodo(anio: number, mes: number): Promise<Fila> {
  const [existente] = await e.sql(
    `SELECT * FROM contabilidad.periodo_contable WHERE fecha_inicio = make_date($1, $2, 1)`,
    [anio, mes],
  );
  return existente ?? e.ok('post', PERIODOS, { anio, mes });
}

describe('Asientos', () => {
  it('registra cabecera y movimientos cuadrados', async () => {
    const data = await e.ok('post', ASIENTO, asiento('2026-07-10', 150.75));
    expect(data.transaccion.fecha_transaccion).toBe('2026-07-10');
    expect(data.movimientos).toHaveLength(2);
    expect(data.totales).toEqual({ debe: 150.75, haber: 150.75 });
  });

  it('una clave repetida devuelve el mismo asiento', async () => {
    const clave = unico('asiento');
    const primero = await e.ok('post', ASIENTO, asiento('2026-07-10', 33), { clave });
    const segundo = await e.ok('post', ASIENTO, asiento('2026-07-10', 33), { clave });
    expect(segundo).toEqual(primero);
  });

  it('rechaza el asiento descuadrado con un mensaje claro', async () => {
    const cuerpo = asiento('2026-07-10', 10);
    cuerpo.movimientos[1].haber = 9;
    const respuesta = await e.llamar('post', ASIENTO, cuerpo);
    expect(respuesta.status).toBe(400);
    expect(respuesta.body.message).toMatch(/balance|cuadra/i);
  });

  it('no se edita por el CRUD: ni cabecera ni movimientos', async () => {
    const data = await e.ok('post', ASIENTO, asiento('2026-07-10', 20));
    const id = data.transaccion.id_transaccion;
    const idMovimiento = data.movimientos[0].id_movimiento_cuenta ?? data.movimientos[0].id_movimiento;
    for (const [ruta, cuerpo] of [
      [`contabilidad/transaccion/${id}`, { glosa: 'cambiada' }],
      [`contabilidad/transaccion-movimiento-cuenta/${idMovimiento}`, { debe: 999 }],
    ] as const) {
      const respuesta = await e.llamar('put', ruta, cuerpo);
      expect([ruta, respuesta.status]).toEqual([ruta, 409]);
      expect(respuesta.body.error.code).toBe('DOCUMENTO_CONTABILIZADO');
    }
  });

  it('se corrige con un reverso, una sola vez aunque lo pidan dos personas', async () => {
    const data = await e.ok('post', ASIENTO, asiento('2026-07-10', 44));
    const id = data.transaccion.id_transaccion;
    const respuestas = await Promise.all(
      [1, 2, 3].map(() => e.llamar('post', `contabilidad/transaccion/${id}/revert`, { motivo: 'Error de carga' })),
    );
    expect(respuestas.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    const reverso = respuestas.find((r) => r.status === 201)?.body.data;
    expect(await netosPorCuenta(e, reverso.asiento_reverso.id_transaccion)).toEqual({
      '1.1.01.001': -44,
      '4.1.05.001': 44,
    });
  });
});

describe('Libros y cuentas inactivas', () => {
  it('una cuenta desactivada con saldo sigue en el balance de comprobación y este cuadra', async () => {
    const [grupo] = await e.sql(`SELECT id_grupo_cuenta FROM contabilidad.cuenta WHERE id_cuenta = $1`, [caja]);
    const cuenta = await e.ok('post', 'contabilidad/cuenta', {
      id_grupo_cuenta: grupo.id_grupo_cuenta,
      codigo: '1.1.01.990',
      nombre_cuenta: 'Caja retirada',
    });
    await e.ok('post', ASIENTO, asiento('2026-07-11', 70, [cuenta.id_cuenta, ingreso]));
    const apagar = await e.llamar('put', `contabilidad/cuenta/${cuenta.id_cuenta}`, { estado_registro: 'Inactivo' });
    expect(apagar.status).toBe(409);

    // Datos de antes de esa regla: cuenta apagada con saldo.
    await e.db.transaction(async (manager) => {
      await manager.query(`SET LOCAL session_replication_role = replica`);
      await manager.query(`UPDATE contabilidad.cuenta SET estado_registro = 'Inactivo' WHERE id_cuenta = $1`, [
        cuenta.id_cuenta,
      ]);
    });

    const balance = await e.ok('get', 'contabilidad/reportes/balance-comprobacion?desde=2026-07-01&hasta=2026-07-31');
    expect(JSON.stringify(balance)).toContain('1.1.01.990');
    const [libro] = await e.sql(`SELECT SUM(debe) = SUM(haber) AS cuadra FROM contabilidad.v_movimiento_contable`);
    expect(libro.cuadra).toBe(true);

    const nuevo = await e.llamar('post', ASIENTO, asiento('2026-07-11', 5, [cuenta.id_cuenta, ingreso]));
    expect([400, 409, 422]).toContain(nuevo.status);
    expect(nuevo.body.message).toMatch(/inactiva/i);
  });
});

describe('Periodos', () => {
  it('cierra, rechaza asientos en el mes cerrado, exige motivo para reabrir y reabre', async () => {
    const { id_periodo } = await periodo(2027, 1);
    await e.ok('post', ASIENTO, asiento('2027-01-05', 10));
    const cierre = await e.ok('post', `${PERIODOS}/${id_periodo}/cerrar`, {});
    expect(cierre.periodo.estado).toBe('CERRADO');

    const rechazado = await e.llamar('post', ASIENTO, asiento('2027-01-06', 10));
    expect(rechazado.status).toBe(409);
    expect(rechazado.body.error.code).toBe('PERIODO_CERRADO');

    expect((await e.llamar('post', `${PERIODOS}/${id_periodo}/reabrir`, {})).status).toBe(400);
    const reabierto = await e.ok('post', `${PERIODOS}/${id_periodo}/reabrir`, { motivo: 'Ajuste' });
    expect(reabierto.estado).toBe('REABIERTO');
    await e.ok('post', ASIENTO, asiento('2027-01-06', 10));
  });

  it('el cierre espera al asiento en curso y ninguno entra después', async () => {
    const { id_periodo } = await periodo(2027, 2);
    const enCurso = e.db.createQueryRunner();
    await enCurso.connect();
    await enCurso.startTransaction();
    const [tx] = await enCurso.query(
      `INSERT INTO contabilidad.transaccion (tipo_transaccion, fecha_transaccion, glosa)
       VALUES ('GENERAL', '2027-02-10', 'En curso') RETURNING id_transaccion`,
    );
    await enCurso.query(
      `INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber)
       VALUES ($1, $2, 25, 0), ($1, $3, 0, 25)`,
      [tx.id_transaccion, caja, ingreso],
    );

    let cerrado = false;
    const cierre = e.ok('post', `${PERIODOS}/${id_periodo}/cerrar`, {}).then((data) => ((cerrado = true), data));
    await new Promise((resolver) => setTimeout(resolver, 700));
    expect(cerrado).toBe(false);
    await enCurso.commitTransaction();
    await enCurso.release();
    expect((await cierre).verificacion).toMatchObject({ totalDebe: '25.00', totalHaber: '25.00' });
  });

  it('con cierre y asientos simultáneos, lo verificado es lo que quedó en el libro', async () => {
    const { id_periodo } = await periodo(2027, 3);
    const envios = Array.from({ length: 12 }, () => e.llamar('post', ASIENTO, asiento('2027-03-10', 10)));
    const [cierre, ...asientos] = await Promise.all([e.ok('post', `${PERIODOS}/${id_periodo}/cerrar`, {}), ...envios]);
    for (const respuesta of asientos) expect([201, 409]).toContain(respuesta.status);
    const aceptados = asientos.filter((respuesta) => respuesta.status === 201).length;
    expect(cierre.verificacion.totalDebe).toBe((aceptados * 10).toFixed(2));
  });
});
