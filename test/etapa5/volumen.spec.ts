import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { cerrar, cerrarMeses, confirmarControl, crearPersonas, fijarHoy, GESTIONES, REPORTES, reportes } from './comun';

jest.setTimeout(600000);

const ASIENTOS = 50_000; // Dos líneas cada uno: 100.000 movimientos.
let e: Entorno;

beforeAll(async () => {
  fijarHoy('2027-01-15T10:00:00-04:00');
  e = await crearEntorno('gestion_volumen');
  const cliente = e.db.createQueryRunner();
  await cliente.connect();
  await cliente.query(`SET statement_timeout = '300s'`);
  // Sin disparadores: aquí se mide el cierre, no la carga. Los números se asignan de una vez.
  await cliente.query(`SET session_replication_role = replica`);
  await cliente.query(
    `WITH nuevos AS (
         INSERT INTO contabilidad.transaccion (fecha_transaccion, tipo_transaccion, glosa)
         SELECT DATE '2026-06-01' + (n % 214), 'GENERAL', 'Volumen ' || n FROM generate_series(1, $1::int) n
         RETURNING id_transaccion AS id),
       cuentas AS (SELECT id_cuenta, row_number() OVER (ORDER BY id_cuenta) - 1 AS k, count(*) OVER () AS total
                     FROM contabilidad.cuenta c JOIN contabilidad.grupo_cuenta g USING (id_grupo_cuenta)
                    WHERE lower(c.estado_registro) = 'activo' AND lower(g.estado_registro) = 'activo')
       INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber)
       SELECT n.id, c.id_cuenta, CASE WHEN lado = 0 THEN importe ELSE 0 END, CASE WHEN lado = 1 THEN importe ELSE 0 END
         FROM (SELECT id, 1 + (id % 997) + 0.01 * (id % 100) AS importe FROM nuevos) n CROSS JOIN generate_series(0, 1) lado
         JOIN cuentas c ON c.k = (n.id * (lado * 7 + 1) + lado) % c.total`,
    [ASIENTOS],
  );
  await cliente.query(`INSERT INTO contabilidad.asiento_numero (id_transaccion, numero)
    SELECT id_transaccion, format('AS-2026-%s', 100000 + row_number() OVER (ORDER BY id_transaccion)) FROM contabilidad.transaccion t
     WHERE NOT EXISTS (SELECT 1 FROM contabilidad.asiento_numero n WHERE n.id_transaccion = t.id_transaccion)`);
  await cliente.query(`SET session_replication_role = origin`);
  await cliente.query('ANALYZE');
  await cliente.release();
});
afterAll(async () => {
  jest.useRealTimers();
  await e?.cerrar();
});

it('cierra un año de 100.000 movimientos dentro del límite de la API, y cuadra al centavo', async () => {
  const [{ n }] = await e.sql(`SELECT count(*)::int AS n FROM contabilidad.transaccion_movimiento_cuenta`);
  expect(n).toBeGreaterThanOrEqual(ASIENTOS * 2);
  const { contador } = await crearPersonas(e);
  const fechas = { fecha_inicio: '2026-01-01', fecha_fin: '2026-12-31' };
  const gestion = await e.ok('post', GESTIONES, fechas, { usuario: contador });
  await cerrarMeses(e, gestion, contador);
  await confirmarControl(e, gestion, contador);

  const tiempos: Fila = {};
  const medir = async <T>(que: string, trabajo: () => Promise<T>): Promise<T> => {
    const inicio = performance.now();
    const resultado = await trabajo();
    tiempos[que] = Math.round(performance.now() - inicio);
    return resultado;
  };
  const antes = await medir('seis reportes', () => reportes(e, '2026-01-01', '2026-12-31'));
  await medir('vista previa', () => e.ok('get', `${GESTIONES}/${gestion.id}/previa`));
  const cierre = await medir('vista previa y cierre', () => cerrar(e, gestion, contador));
  expect(cierre.resultado).toBe(antes.resultados.resultado.valor);
  expect(await medir('reportes del año cerrado', () => reportes(e, '2026-01-01', '2026-12-31'))).toEqual(antes);
  const enero = await e.ok('get', `${REPORTES}/balance-general?fechaCorte=2027-01-31`);
  expect(enero.ecuacionContable.cuadrado).toBe(true);
  if (process.env.VER_TIEMPOS) console.log(tiempos); // eslint-disable-line no-console
  for (const [que, ms] of Object.entries(tiempos)) expect([que, ms < 15_000]).toEqual([que, true]);
});
