import { monitorEventLoopDelay } from 'perf_hooks';
import { unico } from '../../etapa1/datos';
import { crearEntorno, Entorno } from '../../etapa1/entorno';
import { crearPersonas, fijarHoy } from '../comun';
import { CONC, crearCuentaBancaria, csv, FilaBanco, previa, QR, subir } from './comun';

jest.setTimeout(600000);

const FILAS = 10_000;
let e: Entorno;
let contador: number;
beforeAll(async () => {
  fijarHoy('2026-08-10T10:00:00-04:00');
  e = await crearEntorno('conciliacion_volumen');
  contador = (await crearPersonas(e)).contador;
});
afterAll(async () => {
  jest.useRealTimers();
  await e?.cerrar();
});

const medir = async <T>(nombre: string, limite: number, trabajo: () => Promise<T>): Promise<T> => {
  const inicio = performance.now();
  const pausa = monitorEventLoopDelay({ resolution: 10 });
  pausa.enable();
  const resultado = await trabajo();
  const segundos = (performance.now() - inicio) / 1000;
  pausa.disable();
  const ocupada = pausa.max / 1e9;
  if (process.env.MEDIR) console.log(nombre, segundos.toFixed(2), 's; sin atender a otros', ocupada.toFixed(2), 's');
  expect(segundos).toBeLessThan(limite);
  // Lo pesado va en otro hilo: los demás siguen trabajando.
  expect(ocupada).toBeLessThan(2);
  return resultado;
};

it('diez mil movimientos del mismo monto contra diez mil cobros', async () => {
  // El peor caso: casi todo vale Bs 40 y nada tiene referencia.
  await e.db.transaction(async (manager) => {
    // Sin disparadores: aquí se mide la conciliación, no la carga de los cobros.
    await manager.query(`SET LOCAL session_replication_role = replica`);
    await manager.query(
      `WITH t AS (INSERT INTO contabilidad.transaccion (fecha_transaccion, tipo_transaccion, glosa)
         SELECT DATE '2026-06-01' + (n % 60), 'GENERAL', 'Cobro ' || n FROM generate_series(1, $1::int) n RETURNING id_transaccion),
       m AS (SELECT t.id_transaccion, x.codigo, x.debe, x.haber FROM t, (VALUES ('${QR}', 40, 0), ('4.1.01.001', 0, 40)) x(codigo, debe, haber))
       INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber)
       SELECT m.id_transaccion, c.id_cuenta, m.debe, m.haber FROM m JOIN contabilidad.cuenta c USING (codigo)`,
      [FILAS],
    );
  });
  // Sin ANALYZE: lo hace la API al guardar el extracto. Antes, comparar tardaba decenas de segundos.
  const cuenta = await crearCuentaBancaria(e, contador, [QR]);
  const dia = (n: number) => new Date(Date.UTC(2026, 5, 1 + Math.floor((n * 60) / FILAS))).toISOString().slice(0, 10);
  const filas = Array.from({ length: FILAS }, (_, n): FilaBanco => [dia(n), String(500000 + n), `QR PAGO ${n}`, 40]);
  const archivo = csv(filas);

  await medir('vista previa', 15, () => previa(e, cuenta, archivo, contador));
  expect(await medir('guardar', 30, () => subir(e, cuenta, archivo, contador))).toMatchObject({ nuevas: FILAS });
  expect(await medir('volver a subir', 30, () => subir(e, cuenta, archivo, contador))).toMatchObject({
    nuevas: 0,
    repetidas: FILAS,
  });

  const ruta = `${CONC}/cuentas/${cuenta}`;
  const lista = await medir('propuestas', 20, () =>
    e.ok('get', `${ruta}/propuestas?vista=SIN_PAREJA_BANCO&pageSize=200`),
  );
  expect(lista.filas).toHaveLength(200);
  await medir('resumen', 10, () => e.ok('get', `${ruta}/resumen?mes=2026-06`));

  // Doscientos emparejamientos de una vez.
  const banco = lista.filas.map(({ id }: { id: string }) => id);
  const libro = (await e.ok('get', `${ruta}/propuestas?vista=SIN_PAREJA_LIBRO&pageSize=200`)).filas.map(
    ({ id }: { id: string }) => id,
  );
  const grupos = banco.map((id: string, i: number) => ({ banco: [id], libro: [libro[i]] }));
  const envio = { usuario: contador, clave: unico('lote') };
  const hechos = await medir('emparejar 200', 20, () => e.ok('post', `${ruta}/emparejamientos`, { grupos }, envio));
  expect(hechos.conciliados).toBe(200);
});
