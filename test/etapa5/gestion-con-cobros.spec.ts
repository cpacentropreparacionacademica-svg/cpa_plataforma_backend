import { crearCobros, Cobros } from '../etapa4/cobros';
import { clave } from '../etapa3/agenda';
import { crearUsuario } from '../etapa2/personas';
import { Fila } from '../etapa1/entorno';
import { cerrar, cerrarMeses, confirmarControl, fijarHoy, GESTIONES, reportes } from './comun';
jest.setTimeout(300000);
let s: Cobros;
beforeAll(async () => {
  s = await crearCobros('gestion_cobros');
});
afterAll(async () => {
  jest.useRealTimers();
  await s?.e.cerrar();
});
const auxiliares = () =>
  s.e
    .sql(`SELECT (SELECT json_agg(to_jsonb(p) ORDER BY 1) FROM (SELECT to_jsonb(x) AS p FROM contabilidad.partida_abierta x ORDER BY id_partida) p) AS partidas,
  (SELECT json_agg(to_jsonb(p)) FROM (SELECT * FROM contabilidad.paquete_alumno ORDER BY 1) p) AS paquetes,
  (SELECT json_agg(to_jsonb(p)) FROM (SELECT * FROM contabilidad.prepago_sin_horas ORDER BY 1) p) AS prepago,
  (SELECT json_agg(to_jsonb(p)) FROM (SELECT * FROM contabilidad.v_cuadre_auxiliares ORDER BY id_cuenta) p) AS cuadre`);
it('deudas y paquetes conservan documento y antigüedad al cerrar, y se cobran al año siguiente', async () => {
  const usuario = s.contador;
  const [a, b] = s.alumnos;
  await s.reloj('2027-02-15T09:00:00');
  fijarHoy('2027-02-15T09:00:00-04:00');
  const g26 = await s.e.ok('post', GESTIONES, { fecha_inicio: '2026-01-01', fecha_fin: '2026-12-31' }, { usuario });
  const e = {
    ...s.e,
    ok: (m: any, r: string, c?: any, o: any = {}) => s.e.ok(m, r, c, { usuario, ...o }),
  } as typeof s.e;
  await cerrarMeses(e, g26, usuario);
  await confirmarControl(e, g26, usuario);
  await cerrar(e, g26, usuario);
  await s.vender(a, { minutos: 420, precio: '100.00', efectivo: '60.00', debe: '40.00' });
  expect((await s.confirmar(await s.dictar([{ id: b, efectivo: '5.00', debe: '100.00' }]))).status).toBe(200);
  const pendiente = await s.dictar([{ id: b, efectivo: '105.00' }], { inicio: '17:00', fin: '18:30' });
  await s.reloj('2028-01-10T09:00:00');
  fijarHoy('2028-01-10T09:00:00-04:00');
  const g27 = (await e.ok('get', GESTIONES)).find((g: Fila) => g.codigo === '2027');
  const { meses } = await e.ok('get', `${GESTIONES}/${g27.id}`);
  for (const m of meses.slice(0, 11))
    await e.ok(
      'post',
      `contabilidad/reportes/periodos/${m.id}/cerrar`,
      m.codigo === '2027-03' ? { motivo_pendientes: 'Queda uno' } : {},
    );
  await confirmarControl(e, g27, usuario);
  const antes = await auxiliares();
  const rep = await reportes(e, '2027-01-01', '2027-12-31');
  const cierre = await cerrar(e, g27, usuario);
  expect(cierre.aceptadas.map((x: Fila) => x.codigo)).toEqual(expect.arrayContaining(['COBROS_POR_CONFIRMAR']));
  expect(await auxiliares()).toEqual(antes);
  expect(await reportes(e, '2027-01-01', '2027-12-31')).toEqual(rep);
  const c = await s.confirmar(pendiente, { fecha_contable: '2028-01-10' });
  expect(c.status).toBe(200);
  const reabrir = await s.e.llamar(
    'post',
    `${GESTIONES}/${g27.id}/reabrir`,
    { motivo: 'Revisar' },
    { usuario: await crearUsuario(s.e, ['DIRECCION']), clave: clave() },
  );
  expect([reabrir.status, reabrir.body.error]).toEqual([201, undefined]);
  await s.cuadra();
  const [{ malos }] = await s.e.sql(
    `SELECT count(*)::int AS malos FROM contabilidad.v_cuadre_auxiliares WHERE diferencia <> 0 AND entidad_tipo <> 'SIN_TITULAR'`,
  );
  expect(malos).toBe(0);
});

it('la lista de control cuenta los paquetes sin confirmar, y una clase sin declarar no deja cerrar', async () => {
  jest.useRealTimers();
  await s.e.cerrar();
  s = await crearCobros('gestion_cobros');
  const usuario = s.contador;
  const [a] = s.alumnos;
  await s.reloj('2026-10-20T09:00:00');
  const g26 = await s.e.ok('post', GESTIONES, { fecha_inicio: '2026-01-01', fecha_fin: '2026-12-31' }, { usuario });
  const punto = async (codigo: string) => {
    const { puntos } = await s.e.ok('get', `${GESTIONES}/${g26.id}/control`, undefined, { usuario });
    return puntos.find((p: Fila) => p.codigo === codigo);
  };
  expect(await punto('PAQUETES_POR_CONFIRMAR')).toMatchObject({ estado: 'OK', nivel: 'ADVIERTE' });
  const [uno, dos] = [await s.soloVender(a, { efectivo: '300.00', debe: '200.00' }), await s.soloVender(a)];
  await s.contaOk(`paquetes/${dos.id}/observar`, { version_fila: dos.version_fila, motivo: 'No llegó' });
  const espera = await punto('PAQUETES_POR_CONFIRMAR');
  expect(espera).toMatchObject({ estado: 'PENDIENTE', cantidad: 2, ejemplos: [uno.numero, dos.numero] });
  expect(Number(espera.importe)).toBe(800);

  const declarada = await s.dictar([{ id: a, efectivo: '105.00' }], { fecha: '2026-10-21' });
  expect(await punto('CLASES_SIN_DECLARAR')).toMatchObject({ estado: 'OK', nivel: 'BLOQUEA' });
  await s.contaOk(`declaraciones/${declarada.id}/observar`, {
    version_fila: declarada.version_fila,
    motivo: 'Falta declarar',
  });
  // Como las que se cerraron antes de activar los cobros.
  await s.e.db.transaction(async (manager) => {
    await manager.query(`SET LOCAL session_replication_role = replica`);
    for (const tabla of ['declaracion_evento', 'declaracion_alumno', 'declaracion_cobro'])
      await manager.query(`DELETE FROM contabilidad.${tabla} WHERE id_declaracion = $1`, [declarada.id]);
  });
  expect(await punto('CLASES_SIN_DECLARAR')).toMatchObject({
    estado: 'PENDIENTE',
    cantidad: 1,
    ejemplos: [declarada.numero_clase],
  });
});
