import { Client } from 'pg';
import { hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';
import { crearLote, crearProducto } from '../etapa1/datos';
import { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave, crearEscenario, Escenario, LUNES } from './agenda';

jest.setTimeout(240000);

const HOY = hoyLaPaz();

/** Agenda, mercadería, asiento y caja: quien anula, quien vende y quien cierra no se esperan en círculo. */
describe('Orden de los bloqueos con la caja', () => {
  let s: Escenario;
  let bienes: number[];
  let otra: Client;

  const vender = (usuario: number, orden = bienes) =>
    s.e.llamar(
      'post',
      'contabilidad/venta-producto/registrar',
      {
        fecha: HOY,
        monto_efectivo: 10 * orden.length,
        items: orden.map((id_bien) => ({ id_bien, cantidad: 1, precio_unitario: 10 })),
      },
      { usuario, clave: clave() },
    );
  const anular = (id: unknown) =>
    s.e.llamar(
      'post',
      `contabilidad/venta/${String(id)}/anular`,
      { motivo: 'Devolución' },
      { usuario: s.contador, clave: clave() },
    );
  const cerrar = (usuario: number) =>
    s.e.llamar(
      'post',
      'caja/cierres',
      { efectivo_contado: 40, motivo_diferencia: 'Prueba' },
      { usuario, clave: clave() },
    );
  const venta = async (usuario: number): Promise<string> => {
    const { status, body } = await vender(usuario);
    if (status >= 300) throw new Error(JSON.stringify(body));
    return String(body.data.transaccion.id_transaccion);
  };
  const interbloqueos = async () => {
    // Cada conexión publica sus contadores al quedar libre, a lo sumo una vez por segundo.
    await new Promise((seguir) => setTimeout(seguir, 1500));
    const [{ n }] = await s.e.sql(
      `SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()`,
    );
    return n;
  };

  beforeAll(async () => {
    s = await crearEscenario('bloqueos_caja');
    bienes = [await crearProducto(s.e), await crearProducto(s.e)];
    for (const bien of bienes) await crearLote(s.e, bien, 5000, 5);
    otra = new Client({ database: String(s.e.db.options.database) });
    await otra.connect();
  });
  afterAll(async () => {
    await otra?.end();
    await s?.e.cerrar();
  });

  /** Mientras `otra` retiene `paso`, la anulación espera ahí: tiene `antes` y todavía no `despues`. */
  it.each([
    ['la agenda', () => `SELECT servicios_educativos.fn_agenda_turno()`, [], ['bien', 'asiento', 'caja']],
    [
      'la mercadería',
      () => `SELECT 1 FROM inventario.bien WHERE id_bien = ${bienes[1]} FOR NO KEY UPDATE`,
      ['agenda'],
      ['asiento', 'caja'],
    ],
    [
      'el asiento',
      (id: string) => `SELECT 1 FROM contabilidad.transaccion WHERE id_transaccion = ${id} FOR UPDATE`,
      ['agenda', 'bien'],
      ['caja'],
    ],
    [
      'la caja',
      (_: string, cajero: number) =>
        `SELECT contabilidad.fn_caja_turno(${cajero}, (SELECT min(id_tienda) FROM infraestructura.tienda), '${HOY}', true)`,
      ['agenda', 'bien', 'asiento'],
      [],
    ],
  ])('al anular, quien espera %s ya tiene lo anterior y nada de lo siguiente', async (_, paso, antes, despues) => {
    const cajero = await crearUsuario(s.e, ['CAJERO']);
    const id = await venta(cajero);
    const LIBRE: Record<string, string> = {
      agenda: `SELECT pg_try_advisory_xact_lock(6001, 1) AS libre`,
      bien: `SELECT COUNT(*) = 1 AS libre FROM (SELECT 1 FROM inventario.bien WHERE id_bien = ${bienes[0]} FOR NO KEY UPDATE SKIP LOCKED) x`,
      asiento: `SELECT COUNT(*) = 1 AS libre FROM (SELECT 1 FROM contabilidad.transaccion WHERE id_transaccion = ${id} FOR UPDATE SKIP LOCKED) x`,
      caja: `SELECT NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND mode = 'ShareLock'
               AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS libre`,
    };
    await otra.query('BEGIN');
    await otra.query(paso(id, cajero));
    const anulada = Promise.resolve(anular(id)); // Sin esto la petición no sale hasta el `await`.
    let espera = false;
    for (let i = 0; i < 200 && !espera; i += 1) {
      await new Promise((seguir) => setTimeout(seguir, 20));
      // Dentro de una transacción la vista se queda con la primera foto.
      await otra.query('SELECT pg_stat_clear_snapshot()');
      const { rows } = await otra.query(
        `SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database()`,
      );
      espera = rows.length > 0;
    }
    const estado: Fila = {};
    for (const nombre of [...antes, ...despues]) estado[nombre] = (await otra.query(LIBRE[nombre])).rows[0].libre;
    await otra.query('ROLLBACK');
    expect((await anulada).status).toBeLessThan(300);
    expect({ espera, ...estado }).toEqual({
      espera: true,
      ...Object.fromEntries(antes.map((nombre) => [nombre, false])),
      ...Object.fromEntries(despues.map((nombre) => [nombre, true])),
    });
  });

  it('vender, anular, cerrar cajas, cobrar clases y agendar a la vez: ningún interbloqueo', async () => {
    const previos = await interbloqueos();
    const inversos = [...bienes].reverse();
    for (let ronda = 0; ronda < 8; ronda += 1) {
      const cajeros = await Promise.all([1, 2, 3].map(() => crearUsuario(s.e, ['CAJERO'])));
      const ventas: string[] = [];
      for (const cajero of cajeros) ventas.push(await venta(cajero), await venta(cajero));
      const cobrar = (alumno: number) =>
        s.e.llamar(
          'post',
          'contabilidad/venta-clase/registrar-batch',
          {
            fecha: LUNES,
            items: [
              {
                ...{ id_estudiante: s.alumnos[alumno], id_tutor: s.tutorBeto, id_aula: s.aula2 },
                ...{ id_materia_tree: s.materia, motivo_clase: 'APOYO', precio_unitario: 70, efectivo: 70 },
                ...{ hora_ingreso: `${10 + ronda}:00`, hora_salida: `${11 + ronda}:00` },
              },
            ],
          },
          { usuario: s.contador, clave: clave() },
        );
      const clase = await cobrar(1);
      expect(clase.status).toBe(201);
      const [{ id: ventaClase }] = await s.e.sql(
        `SELECT MAX(id_transaccion) AS id FROM contabilidad.transaccion_venta WHERE id_clase_por_hora IS NOT NULL`,
      );
      const dia = `2027-04-${String(5 + ronda).padStart(2, '0')}`;
      const respuestas = await Promise.all([
        ...cajeros.flatMap((cajero, i) => [
          vender(cajero, i % 2 ? inversos : bienes),
          cerrar(cajero),
          anular(ventas[2 * i]),
          vender(cajero, i % 2 ? bienes : inversos),
          anular(ventas[2 * i + 1]),
        ]),
        anular(ventaClase),
        cobrar(2),
        s.e.llamar('post', 'agenda/citas', s.cita({ fecha: dia }), { usuario: s.coordinacion, clave: clave() }),
      ]);
      const deLaCaja = respuestas.slice(0, 15).map(({ status }) => (status < 300 ? 'bien' : status));
      expect(deLaCaja).toEqual(Array(15).fill('bien'));
      expect(respuestas.filter(({ status, body }) => status >= 500 || body.error?.code === 'REINTENTAR')).toEqual([]);
      // Nada se perdió: lo contado en el cierre más lo posterior es todo lo que pasó por la caja.
      const cajas = await s.e.sql(
        `SELECT COUNT(*)::int AS todos, COUNT(*) FILTER (WHERE m.posterior)::int + MAX(c.ventas + c.anulaciones) AS explicados
           FROM contabilidad.v_movimiento_caja m JOIN contabilidad.cierre_caja c USING (id_cierre)
          WHERE m.cajero = ANY ($1::bigint[]) GROUP BY m.cajero`,
        [cajeros],
      );
      expect(cajas).toEqual(Array(3).fill({ todos: 6, explicados: 6 }));
    }
    expect(await interbloqueos()).toBe(previos);
  });
});
