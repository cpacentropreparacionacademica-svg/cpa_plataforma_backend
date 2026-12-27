import { spawnSync } from 'child_process';
import path from 'path';
import { Client } from 'pg';
import { migrarHastaAntesDe } from '../etapa2/migraciones-anteriores';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import {
  asentar,
  cerrar,
  cerrarMeses,
  confirmarControl,
  crearPersonas,
  fijarHoy,
  GESTIONES,
  Personas,
  solicitudDeCierre,
} from './comun';

jest.setTimeout(300000);

let e: Entorno;
let quien: Personas;
let antes: Fila[];
let gestion: Fila;

const FOTO = `SELECT 'asiento' AS que, to_jsonb(t) AS fila FROM contabilidad.transaccion t
  UNION ALL SELECT 'linea', to_jsonb(m) FROM contabilidad.transaccion_movimiento_cuenta m
  UNION ALL SELECT 'periodo', to_jsonb(p) FROM contabilidad.periodo_contable p
  UNION ALL SELECT 'cuenta', to_jsonb(c) FROM contabilidad.configuracion_cuenta_operativa c WHERE codigo !~ '^(RESULTADO|PASIVO_|GASTO_(COMPRA|INTERESES|CARGOS|DIFERENCIA)|ACTIVO_COMPRA_|INGRESO_(DIFERENCIA|MATRICULA|OTROS_COBROS)|SALDO_ANTERIOR_CXC|(RECUPERACION_)?INCOBRABLES)'
  ORDER BY 1, 2`;

const migrar = () =>
  spawnSync('node', ['scripts/migrate-prod.js'], { cwd: path.resolve(__dirname, '../..'), env: process.env, encoding: 'utf8' }); // prettier-ignore

/** Una base en uso con la versión anterior: asientos de tres años, uno revertido y un mes cerrado. */
async function baseAnterior(cliente: Client): Promise<void> {
  await migrarHastaAntesDe(cliente, '080');
  await cliente.query(`
    INSERT INTO contabilidad.periodo_contable (codigo, anio, mes, fecha_inicio, fecha_fin, estado) VALUES
      ('2026-08', 2026, 8, '2026-08-01', '2026-08-31', 'ABIERTO');
    DO $$
    DECLARE
      v_dia date;
      v_id bigint;
      v_caja bigint := (SELECT id_cuenta FROM contabilidad.cuenta WHERE codigo = '1.1.01.001');
      v_ingreso bigint := (SELECT id_cuenta FROM contabilidad.cuenta WHERE codigo = '4.1.05.001');
    BEGIN
      FOREACH v_dia IN ARRAY ARRAY['2026-08-03', '2027-02-01', '2026-06-01', '2025-11-30']::date[] LOOP
        INSERT INTO contabilidad.transaccion (fecha_transaccion, tipo_transaccion, glosa) VALUES (v_dia, 'GENERAL', 'Anterior')
        RETURNING id_transaccion INTO v_id;
        INSERT INTO contabilidad.transaccion_movimiento_cuenta (id_transaccion, id_cuenta, debe, haber)
        VALUES (v_id, v_caja, 10.1, 0), (v_id, v_ingreso, 0, 10.1);
      END LOOP;
    END $$;
    UPDATE contabilidad.periodo_contable SET estado = 'CERRADO', fecha_cierre = now(), id_usuario_cierre = 1 WHERE codigo = '2026-08';`);
  await cliente.query(`SET timezone = 'UTC'`);
  antes = (await cliente.query(FOTO)).rows;
}

beforeAll(async () => {
  fijarHoy('2027-01-15T10:00:00-04:00');
  e = await crearEntorno('gestion_migracion', { preparar: baseAnterior });
  quien = await crearPersonas(e);
});
afterAll(async () => {
  jest.useRealTimers();
  await e?.cerrar();
});

it('no cambia ningún dato y numera los asientos por año, en el orden en que se registraron', async () => {
  expect(antes.length).toBeGreaterThan(30);
  // La misma hora se escribe distinto según la zona de cada conexión.
  const despues = await e.db.transaction(async (manager) => {
    await manager.query(`SET LOCAL timezone = 'UTC'`);
    return manager.query(FOTO);
  });
  expect(JSON.parse(JSON.stringify(despues))).toEqual(JSON.parse(JSON.stringify(antes)));
  const numeros = await e.sql(`SELECT t.fecha_transaccion::text AS fecha, n.numero
    FROM contabilidad.asiento_numero n JOIN contabilidad.transaccion t USING (id_transaccion) ORDER BY t.id_transaccion`);
  expect(numeros.map(({ fecha, numero }) => [fecha, numero])).toEqual([
    ['2026-05-31', 'AS-2026-0001'],
    ['2026-08-03', 'AS-2026-0002'],
    ['2027-02-01', 'AS-2027-0001'],
    ['2026-06-01', 'AS-2026-0003'],
    ['2025-11-30', 'AS-2025-0001'],
  ]);
});

it('repetirla no hace nada', () => {
  const { status, stdout } = migrar();
  expect([status, stdout.match(/^RUN/gm)]).toEqual([0, null]);
});

it('sin gestiones, los meses se siguen cerrando sueltos como antes', async () => {
  const { id_periodo } = await e.ok('post', 'contabilidad/reportes/periodos', { anio: 2026, mes: 10 });
  await e.ok('post', `contabilidad/reportes/periodos/${id_periodo}/cerrar`, {});
  await e.ok('post', `contabilidad/reportes/periodos/${id_periodo}/reabrir`, { motivo: 'Prueba' });
});

it('la gestión conserva los meses que ya estaban cerrados', async () => {
  gestion = await e.ok('post', GESTIONES, await e.ok('get', `${GESTIONES}/sugerida`), { usuario: quien.contador });
  expect(gestion.meses.filter((m: Fila) => m.estado === 'CERRADO').map((m: Fila) => m.codigo)).toEqual(['2026-08']);
  expect(gestion.meses).toHaveLength(12);
});

/** Lo que hace la migración 070 (cobros) si se instala después de esta. */
it('si las partidas abiertas llegan después, no se cierra hasta exceptuar los asientos de cierre', async () => {
  await e.sql(`CREATE TABLE contabilidad.partida_de_prueba (id_transaccion bigint)`);
  await e.sql(`CREATE OR REPLACE FUNCTION contabilidad.fn_movimiento_a_partida() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO contabilidad.partida_de_prueba VALUES (NEW.id_transaccion); RETURN NULL; END $$`);
  await e.sql(`DROP TRIGGER IF EXISTS trg_movimiento_a_partida ON contabilidad.transaccion_movimiento_cuenta`);
  await e.sql(`CREATE TRIGGER trg_movimiento_a_partida AFTER INSERT ON contabilidad.transaccion_movimiento_cuenta
    FOR EACH ROW EXECUTE FUNCTION contabilidad.fn_movimiento_a_partida()`);
  await e.sql(`CREATE OR REPLACE FUNCTION contabilidad.fn_numerar_asiento() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN INSERT INTO contabilidad.asiento_numero SELECT NEW.id_transaccion, infraestructura.fn_siguiente_numero('AS', NEW.fecha_transaccion);
    RETURN NULL; END $$`);
  await cerrarMeses(e, gestion, quien.contador);
  await confirmarControl(e, gestion, quien.contador);
  const intento = await e.llamar('post', `${GESTIONES}/${gestion.id}/cerrar`, await solicitudDeCierre(e, gestion), {
    usuario: quien.contador,
    clave: 'cerrar-sin-ajustar',
  });
  expect([intento.status, intento.body.error.code]).toEqual([409, 'INSTALACION_INCOMPLETA']);

  expect(migrar().status).toBe(0);
  const normal = await asentar(e, '2026-12-05', [['1.1.01.001', 2], ['4.1.05.001', -2]]); // prettier-ignore
  await cerrar(e, gestion, quien.contador);
  const partidas = await e.sql(`SELECT DISTINCT id_transaccion::int AS id FROM contabilidad.partida_de_prueba`);
  expect(partidas).toEqual([{ id: normal }]);
});

it('con un año que no es el calendario, los asientos se numeran por gestión', async () => {
  const maximo = async (serie: string) => {
    const [{ numero }] = await e.sql(
      `SELECT max(numero) AS numero FROM contabilidad.asiento_numero WHERE numero LIKE $1`,
      [`${serie}%`],
    );
    return numero;
  };
  expect(await maximo('AS-2027')).toBe('AS-2027-0003');
  fijarHoy('2028-08-15T10:00:00-04:00');
  await e.ok('post', GESTIONES, { fecha_inicio: '2028-01-01', fecha_fin: '2028-06-30' });
  await e.ok('post', GESTIONES, { fecha_inicio: '2028-07-01', fecha_fin: '2029-06-30' });
  await asentar(e, '2028-08-03', [['1.1.01.001', 2], ['4.1.05.001', -2]]); // prettier-ignore
  expect([await maximo('AS-2028'), await maximo('AS-2029')]).toEqual([null, 'AS-2029-0001']);
});
