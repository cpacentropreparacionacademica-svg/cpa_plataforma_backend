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
  REPORTES,
  reportes,
  solicitudDeCierre,
} from './comun';

jest.setTimeout(300000);

let e: Entorno;
let quien: Personas;
let gestion: Fila;
let escuela: Fila;
const fechas = { fecha_inicio: '2026-01-01', fecha_fin: '2026-12-31' };

beforeEach(async () => {
  fijarHoy('2027-01-15T10:00:00-04:00');
  e = await crearEntorno('gestion_revision');
  quien = await crearPersonas(e);
  escuela = await crearEscuela(e);
});
afterEach(async () => {
  jest.useRealTimers();
  await e?.cerrar();
});

async function preparar(): Promise<void> {
  gestion = await e.ok('post', GESTIONES, fechas, { usuario: quien.contador });
  await cerrarMeses(e, gestion, quien.contador);
  await confirmarControl(e, gestion, quien.contador);
}
const pedirCierre = (cuerpo: unknown) =>
  e.llamar('post', `${GESTIONES}/${gestion.id}/cerrar`, cuerpo, { usuario: quien.contador, clave: unico('cerrar') });

const cuerpoDeAsiento = async (fecha: string) => ({
  transaccion: { tipo_transaccion: 'GENERAL', fecha_transaccion: fecha, glosa: 'Tarde' },
  movimientos: (await lineasDe(e, [['1.1.01.001', 9], ['4.1.05.001', -9]])).map((l) => ({ debe: 0, haber: 0, ...l })), // prettier-ignore
});

/** Quien está a medias de algo mientras se pide el cierre. */
async function aMedias(sql: string, parametros: unknown[] = []) {
  const conexion = e.db.createQueryRunner();
  await conexion.connect();
  await conexion.startTransaction();
  await conexion.query(sql, parametros);
  return {
    query: (consulta: string, valores?: unknown[]) => conexion.query(consulta, valores),
    confirmar: async () => {
      try {
        await conexion.commitTransaction();
      } finally {
        await conexion.release();
      }
    },
  };
}

describe('Antes de la primera gestión', () => {
  it('el resultado del cierre es el del estado de resultados, y lo anterior se avisa y se traslada', async () => {
    await asentar(e, '2025-12-15', [['1.1.01.001', 10.1], ['4.1.05.001', -10.1]]); // prettier-ignore
    await asentar(e, '2026-07-01', [['1.1.01.001', 40], ['4.1.05.001', -40]]); // prettier-ignore
    await preparar();
    const antes = await reportes(e, '2026-01-01', '2026-12-31');
    const previa = await e.ok('get', `${GESTIONES}/${gestion.id}/previa`);
    expect(previa.resultado).toMatchObject({ ingresos: '40.00', valor: '40.00' });
    const cierre = await cerrar(e, gestion, quien.contador);
    expect(cierre).toMatchObject({ resultado: antes.resultados.resultado.valor, trasladado: '11642.06' });
    expect(await reportes(e, '2026-01-01', '2026-12-31')).toEqual(antes);
  });

  it('avisa de lo anterior aunque no haya balance de apertura', async () => {
    const [{ id }] = await e.sql(
      `SELECT id_transaccion AS id FROM contabilidad.transaccion WHERE sub_tipo_transaccion LIKE 'BALANCE_APERTURA%'`,
    );
    await e.ok('post', `contabilidad/transaccion/${id}/revert`, { motivo: 'Prueba', fecha_transaccion: '2026-05-31' });
    await asentar(e, '2025-12-15', [['1.1.01.001', 10], ['4.1.05.001', -10]]); // prettier-ignore
    gestion = await e.ok('post', GESTIONES, fechas);
    const { puntos } = await e.ok('get', `${GESTIONES}/${gestion.id}/control`);
    expect(puntos.find((p: Fila) => p.codigo === 'MOVIMIENTOS_ANTERIORES')).toMatchObject({ cantidad: 1 });
  });

  it('con la gestión cerrada no entra un asiento de una fecha sin mes: cambiaría el balance cerrado', async () => {
    await preparar();
    await cerrar(e, gestion, quien.contador);
    const antes = await reportes(e, '2026-01-01', '2026-12-31');
    const tarde = await e.llamar('post', ASIENTO, await cuerpoDeAsiento('2025-11-11'));
    expect([tarde.status, tarde.body.error?.code]).toEqual([409, 'PERIODO_CERRADO']);
    expect(await reportes(e, '2026-01-01', '2026-12-31')).toEqual(antes);
    await e.ok('post', `${GESTIONES}/${gestion.id}/reabrir`, { motivo: 'Falta' }, { usuario: quien.direccion, clave: unico('r') }); // prettier-ignore
    await asentar(e, '2025-11-11', [['1.1.01.001', 9], ['4.1.05.001', -9]]); // prettier-ignore
  });

  it('un asiento de esa fecha a medias hace esperar al cierre, que avisa del cambio', async () => {
    await preparar();
    const cuerpo = await solicitudDeCierre(e, gestion);
    const { movimientos } = await cuerpoDeAsiento('2025-11-11');
    const otro = await aMedias(
      `WITH t AS (INSERT INTO contabilidad.transaccion (fecha_transaccion, tipo_transaccion, glosa)
                  VALUES ('2025-11-11', 'GENERAL', 'En curso') RETURNING id_transaccion)
       SELECT set_config('prueba.id', id_transaccion::text, true) FROM t`,
    );
    for (const { id_cuenta, debe, haber } of movimientos as Fila[]) {
      await otro.query(
        `INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber)
         VALUES (current_setting('prueba.id')::bigint, $1, $2, $3)`,
        [id_cuenta, debe, haber],
      );
    }
    const cierre = pedirCierre(cuerpo);
    await Promise.race([cierre, new Promise((seguir) => setTimeout(seguir, 500))]);
    await otro.confirmar();
    const respuesta = await cierre;
    expect([respuesta.status, respuesta.body.error?.code]).toEqual([409, 'CONTROL_PENDIENTE']);
    expect(respuesta.body.error.puntos[0].codigo).toBe('MOVIMIENTOS_ANTERIORES');
  });
});

describe('Una clase abierta en una gestión cerrada', () => {
  const datos = async () => ({
    id_aula: escuela.id_aula,
    id_tutor: escuela.id_tutor,
    id_materia_tree: escuela.id_materia_tree,
    id_estudiante: await crearEstudiante(e),
    motivo: 'APOYO',
    modalidad: 'PRESENCIAL',
  });

  it('no se registra después del cierre; la del 1 de enero, sí', async () => {
    await preparar();
    await cerrar(e, gestion, quien.contador);
    const crear = async (hora_llegada: string) =>
      e.llamar('post', 'servicios_educativos/clase-por-hora', { ...(await datos()), hora_llegada });
    const tarde = await crear('2026-12-31T23:59:00');
    expect([tarde.status, tarde.body.error?.code]).toEqual([409, 'GESTION_CERRADA']);
    expect((await crear('2027-01-01T00:00:00')).status).toBe(201);
  });

  it('si se está abriendo mientras se cierra, el cierre la espera y la ve', async () => {
    await preparar();
    const cuerpo = await solicitudDeCierre(e, gestion);
    const { id_aula, id_tutor, id_materia_tree, id_estudiante } = await datos();
    const otro = await aMedias(
      `INSERT INTO servicios_educativos.clase_por_hora (id_aula, id_tutor, id_materia_tree, id_estudiante, motivo, modalidad, hora_llegada)
       VALUES ($1, $2, $3, $4, 'APOYO', 'PRESENCIAL', '2026-12-31 20:30')`,
      [id_aula, id_tutor, id_materia_tree, id_estudiante],
    );
    await otro.query(`SET CONSTRAINTS ALL IMMEDIATE`);
    const cierre = pedirCierre(cuerpo);
    await Promise.race([cierre, new Promise((seguir) => setTimeout(seguir, 500))]);
    await otro.confirmar();
    const respuesta = await cierre;
    expect([respuesta.status, respuesta.body.error?.code]).toEqual([409, 'CONTROL_PENDIENTE']);
    expect(respuesta.body.error.puntos).toEqual([expect.objectContaining({ codigo: 'CLASES_ABIERTAS' })]);
  });
});

it('ventas que entran durante el cierre: o están dentro y se avisa, o se rechazan', async () => {
  const bien = await crearProducto(e);
  await crearLote(e, bien, 200, 5, '2026-06-01');
  await preparar();
  const vender = () =>
    e.llamar('post', 'contabilidad/venta-producto/registrar', {
      fecha: '2026-12-31',
      monto_efectivo: 12,
      items: [{ id_bien: bien, cantidad: 1, precio_unitario: 12 }],
    });
  let cierre: Fila | undefined;
  const ventas: Fila[] = [];
  for (let vuelta = 0; vuelta < 8 && !cierre; vuelta += 1) {
    const cuerpo = await solicitudDeCierre(e, gestion);
    const [respuesta, ...otras] = await Promise.all([pedirCierre(cuerpo), ...(vuelta < 5 ? [1, 2, 3, 4].map(vender) : [])]); // prettier-ignore
    ventas.push(...otras);
    if (respuesta.status === 201) cierre = respuesta.body.data;
    else
      expect(['VISTA_PREVIA_DESACTUALIZADA', 'CONTROL_PENDIENTE', 'REINTENTAR']).toContain(respuesta.body.error.code);
  }
  for (const venta of ventas.filter((v) => v.status >= 300))
    expect([venta.status, venta.body.error.code]).toEqual([409, 'PERIODO_CERRADO']);
  const { resultados, balance } = await reportes(e, '2026-01-01', '2026-12-31');
  expect(resultados.ingresos.total).toBe((ventas.filter((v) => v.status < 300).length * 12).toFixed(2));
  expect(cierre?.resultado).toBe(resultados.resultado.valor);
  const definitivo = await e.ok('get', `${GESTIONES}/${gestion.id}/balance-cierre`);
  expect(definitivo.activo.total).toBe(balance.activo.total);
  expect(await descuadres(e)).toEqual({});
});

it('tres años al azar, con saldos contrarios, pérdidas y reaperturas, coinciden con un cálculo aparte', async () => {
  let semilla = 20261226;
  const azar = (n: number) => (semilla = (semilla * 48271) % 2147483647) % n;
  const cuentas = await e.sql(`SELECT c.id_cuenta::text AS id, g.tipo::text, g.sub_tipo::text FROM contabilidad.cuenta c
    JOIN contabilidad.grupo_cuenta g USING (id_grupo_cuenta)
    WHERE lower(c.estado_registro) = 'activo' AND lower(g.estado_registro) = 'activo' AND c.codigo NOT IN ('3.4.001', '3.5.001') ORDER BY 1`);
  const cuentaDe = async (codigo: string) =>
    (await e.sql(`SELECT id_cuenta::text AS id FROM contabilidad.cuenta WHERE codigo = $1`, [codigo]))[0].id;
  const [gestionId, acumuladoId] = [await cuentaDe('3.5.001'), await cuentaDe('3.4.001')];

  // Saldos en centavos, llevados aquí sin leer la base.
  const saldos = new Map<string, number>();
  const sumar = (id: string, centavos: number) => saldos.set(id, (saldos.get(id) ?? 0) + centavos);
  for (const m of await e.sql(
    `SELECT id_cuenta::text AS id, debe, haber FROM contabilidad.transaccion_movimiento_cuenta`,
  ))
    sumar(m.id, Math.round(Number(m.debe) * 100) - Math.round(Number(m.haber) * 100));
  const asiento = async (fecha: string) => {
    const lineas: Fila[] = [];
    let resto = 0;
    for (let i = 0; i < 2 + azar(5); i += 1) {
      const importe = (azar(2) ? 1 : -1) * (1 + azar(900_000));
      lineas.push({ id: cuentas[azar(cuentas.length)].id, importe });
      resto -= importe;
    }
    if (resto) lineas.push({ id: cuentas[azar(cuentas.length)].id, importe: resto });
    const movimientos = lineas.map(({ id, importe }) => ({
      id_cuenta: id,
      debe: Math.max(importe, 0) / 100,
      haber: Math.max(-importe, 0) / 100,
    }));
    await e.ok('post', ASIENTO, { transaccion: { tipo_transaccion: 'GENERAL', fecha_transaccion: fecha, glosa: 'Azar' }, movimientos }); // prettier-ignore
    for (const { id, importe } of lineas) sumar(id, importe);
  };

  for (const anio of [2026, 2027, 2028]) {
    fijarHoy(`${anio + 1}-01-20T10:00:00-04:00`);
    if (anio === 2026) gestion = await e.ok('post', GESTIONES, fechas, { usuario: quien.contador });
    else gestion = (await e.ok('get', GESTIONES)).find((g: Fila) => g.codigo === String(anio)) as Fila;
    for (let i = 0; i < 25; i += 1) {
      const mes = 1 + azar(12);
      await asiento(`${anio}-${String(mes).padStart(2, '0')}-${String(1 + azar(28)).padStart(2, '0')}`);
    }
    await cerrarMeses(e, gestion, quien.contador);
    await confirmarControl(e, gestion, quien.contador);
    const antes = await reportes(e, `${anio}-01-01`, `${anio}-12-31`);
    let cierre = await cerrar(e, gestion, quien.contador);
    if (azar(2) || anio === 2027) {
      await e.ok('post', `${GESTIONES}/${gestion.id}/reabrir`, { motivo: 'Otra vez' }, { usuario: quien.direccion, clave: unico('r') }); // prettier-ignore
      await confirmarControl(e, gestion, quien.contador);
      cierre = await cerrar(e, gestion, quien.contador);
    }
    expect(await reportes(e, `${anio}-01-01`, `${anio}-12-31`)).toEqual(antes);

    let resultado = 0;
    for (const { id, tipo } of cuentas) {
      if (tipo !== 'RESULTADOS') continue;
      resultado -= saldos.get(id) ?? 0;
      saldos.delete(id);
    }
    expect([anio, cierre.resultado]).toEqual([anio, (resultado / 100).toFixed(2)]);
    sumar(gestionId, -resultado);
    const esperado = Object.fromEntries([...saldos].filter(([, centavos]) => centavos !== 0));
    const definitivo = await e.ok('get', `${GESTIONES}/${gestion.id}/balance-cierre`);
    const lineas = ['activo', 'pasivo', 'patrimonio'].flatMap((g) => definitivo[g].lineas as Fila[]);
    const centavos = (l: Fila) => Math.round(Number(l.debe) * 100) - Math.round(Number(l.haber) * 100);
    expect(Object.fromEntries(lineas.map((l) => [l.id_cuenta, centavos(l)]))).toEqual(esperado);
    sumar(acumuladoId, saldos.get(gestionId) ?? 0);
    saldos.delete(gestionId);
    const enero = await e.ok('get', `${REPORTES}/balance-comprobacion?desde=${anio + 1}-01-01&hasta=${anio + 1}-01-01&pageSize=200`); // prettier-ignore
    const finales = enero.items.map((i: Fila) => [String(i.idCuenta), Math.round(Number(i.saldoFinal) * 100)]);
    expect(Object.fromEntries(finales.filter(([, final]: [string, number]) => final !== 0))).toEqual(
      Object.fromEntries([...saldos].filter(([, valor]) => valor !== 0)),
    );
  }
  expect(await descuadres(e)).toEqual({});
});

it('la base no acepta un paquete incompleto', async () => {
  await preparar();
  await cerrar(e, gestion, quien.contador);
  await expect(
    e.sql(`UPDATE contabilidad.asiento_de_gestion SET vigente = false WHERE vigente AND clase = 'APERTURA'`),
  ).rejects.toThrow(/quedaría incompleto/);
});
