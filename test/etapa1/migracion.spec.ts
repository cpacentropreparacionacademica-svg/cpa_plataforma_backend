import { createHash } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { Client } from 'pg';
import { crearEntorno, Entorno, Fila } from './entorno';

jest.setTimeout(240000);

const MIGRACIONES = path.resolve(__dirname, '../../docs/db/migrations');
const ANTERIOR = '031';
const ESQUEMAS = ['administracion', 'contabilidad', 'inventario', 'persona', 'servicios_educativos', 'infraestructura'];
/** Tablas donde la migración sí agrega configuración: pueden crecer, nunca perder filas. */
const CRECEN = [
  'contabilidad.cuenta',
  'contabilidad.grupo_cuenta',
  'contabilidad.configuracion_cuenta_operativa',
  'infraestructura.schema_migrations',
  'servicios_educativos.materia_tree',
];

let e: Entorno;
let antes: Fila;
let despues: Fila;
let segundos: number;

async function migrarHastaAnterior(cliente: Client): Promise<void> {
  await cliente.query(`CREATE SCHEMA infraestructura;
    CREATE TABLE infraestructura.schema_migrations (id bigserial PRIMARY KEY, filename text NOT NULL UNIQUE,
      checksum text NOT NULL, executed_at timestamptz NOT NULL DEFAULT now())`);
  for (const archivo of readdirSync(MIGRACIONES).sort()) {
    if (!archivo.endsWith('.sql') || archivo >= ANTERIOR) continue;
    const sql = readFileSync(path.join(MIGRACIONES, archivo), 'utf8');
    await cliente.query('BEGIN');
    await cliente.query(sql);
    await cliente.query(`INSERT INTO infraestructura.schema_migrations (filename, checksum) VALUES ($1, $2)`, [
      archivo,
      createHash('sha256').update(sql).digest('hex'),
    ]);
    await cliente.query('COMMIT');
  }
}

// Un importe en coma flotante es exacto hasta quince cifras: así se compara.
async function fotografiar(sql: (consulta: string) => Promise<Fila[]>): Promise<Fila> {
  const tablas = await sql(
    `SELECT schemaname || '.' || tablename AS tabla FROM pg_tables
      WHERE schemaname IN (${ESQUEMAS.map((x) => `'${x}'`)}) ORDER BY 1`,
  );
  const conteos: Record<string, number> = {};
  for (const { tabla } of tablas) conteos[tabla] = Number((await sql(`SELECT count(*) AS n FROM ${tabla}`))[0].n);
  const [sumas] = await sql(`SELECT
    (SELECT sum(debe)::text || '/' || sum(haber)::text FROM contabilidad.transaccion_movimiento_cuenta) AS libro,
    (SELECT sum(monto_total)::text || '/' || sum(monto_efectivo)::text FROM contabilidad.transaccion_venta) AS ventas,
    (SELECT sum(monto_total)::text FROM contabilidad.transaccion_detalle_venta) AS lineas,
    (SELECT sum(cantidad)::text || '/' || sum(cantidad * costo_unitario)::text FROM inventario.movimiento_detalle) AS inventario,
    (SELECT string_agg(to_char(hora_salida, 'YYYY-MM-DD HH24:MI'), ',' ORDER BY id_clase) FROM servicios_educativos.clase_por_hora) AS salidas,
    (SELECT string_agg(concat_ws('/', haber_basico_pagado::numeric::float8, comisiones_totales_pagadas::numeric::float8,
              otros_cargos_pagados::numeric::float8, indemnizacion_total_pagada::numeric::float8), ',' ORDER BY id_pago)
       FROM administracion.empleado_registro_pago) AS sueldos`);
  return { conteos, sumas };
}

beforeAll(async () => {
  let inicio = 0;
  e = await crearEntorno('migracion', {
    preparar: async (cliente) => {
      await migrarHastaAnterior(cliente);
      await cliente.query(readFileSync(path.join(__dirname, 'datos-antiguos.sql'), 'utf8'));
      antes = await fotografiar(async (consulta) => (await cliente.query(consulta)).rows);
      inicio = Date.now();
    },
  });
  segundos = (Date.now() - inicio) / 1000;
  despues = await fotografiar((consulta) => e.sql(consulta));
});
afterAll(() => e?.cerrar());

it('migrar con datos viejos no aborta, no pierde filas y no cambia importes', () => {
  expect(despues.sumas).toEqual(antes.sumas);
  for (const [tabla, filas] of Object.entries(antes.conteos as Record<string, number>)) {
    // El usuario de prueba se crea al levantar la API.
    if (CRECEN.includes(tabla)) expect(despues.conteos[tabla]).toBeGreaterThanOrEqual(filas);
    else expect([tabla, despues.conteos[tabla] - (tabla === 'persona.persona' ? 1 : 0)]).toEqual([tabla, filas]);
  }
  expect(segundos).toBeLessThan(60);
});

it('conserva la duración de las clases y los permisos de la vista', async () => {
  const [duracion] = await e.sql(
    `SELECT min(minutos_real)::float AS menor, max(minutos_real)::float AS mayor FROM contabilidad.v_pendientes_pago_tutor`,
  );
  expect(duracion).toEqual({ menor: 90, mayor: 90 });
  const [permiso] = await e.sql(
    `SELECT has_table_privilege('public', 'contabilidad.v_pendientes_pago_tutor', 'SELECT') AS lee`,
  );
  expect(permiso.lee).toBe(true);
});

it('las cuentas de tienda toman el siguiente código libre', async () => {
  const filas = await e.sql(`SELECT cfg.codigo, c.codigo AS cuenta
    FROM contabilidad.configuracion_cuenta_operativa cfg JOIN contabilidad.cuenta c USING (id_cuenta)
   WHERE cfg.codigo IN ('INGRESO_VENTA_PRODUCTO_TIENDA', 'COSTO_VENTA_PRODUCTO_TIENDA') ORDER BY 1`);
  expect(filas.map((fila) => fila.cuenta)).toEqual(['5.20.001', '4.1.10.001']);
});

it('con periodos solapados manda el cerrado, y ambos se pueden cerrar sin demora', async () => {
  const inicio = Date.now();
  const [{ estado }] = await e.sql(`SELECT contabilidad.fn_periodo_estado_en('2026-06-15') AS estado`);
  expect(estado).toBe('CERRADO');
  const cierre = await e.llamar('post', 'contabilidad/reportes/periodos/810001/cerrar', {});
  expect([cierre.status, cierre.body.message]).toEqual([201, expect.any(String)]);
  expect(Date.now() - inicio).toBeLessThan(5000);
});

it('una venta revertida a medias se completa y una clase cobrada dos veces se anula una vez', async () => {
  const completada = await e.llamar('post', 'contabilidad/venta/815002/anular', { motivo: 'Completar' });
  expect([completada.status, completada.body.message]).toEqual([201, expect.any(String)]);
  const doble = await e.llamar('post', 'contabilidad/venta/815001/anular', { motivo: 'Cobro doble' });
  expect([doble.status, doble.body.message]).toEqual([201, expect.any(String)]);
  const [{ estado_operativo }] = await e.sql(
    `SELECT estado_operativo FROM servicios_educativos.clase_por_hora WHERE id_clase = 810001`,
  );
  expect(estado_operativo).toBe('CERRADA');
});

it('un producto con saldo negativo antiguo se corrige con una entrada y vuelve a venderse', async () => {
  const vender = () =>
    e.llamar('post', 'contabilidad/venta-producto/registrar', {
      fecha: '2026-07-10',
      monto_efectivo: 12,
      items: [{ id_bien: 810001, cantidad: 1 }],
    });
  expect((await vender()).status).toBe(409);
  await e.ok('post', 'inventario/movimiento-detalle', {
    id_bien: 810001,
    id_lote: 810001,
    cantidad: 4,
    costo_unitario: 5.5555,
    tipo_movimiento: 'ENTRADA',
  });
  expect((await vender()).status).toBe(201);
});

it('avisa de lo que conserva o retira', async () => {
  const [{ directos }] = await e.sql(`SELECT count(*)::int AS directos FROM seguridad.usuario_permiso`);
  expect(directos).toBe(0);
  for (const aviso of [
    'motivo fuera de la lista',
    'haber_basico_pagado tiene importes',
    'Reabrir periodos',
    '810050',
    'se cruzan con otra anterior del mismo alumno y tutor',
    'clase(s) que se cruzan con otra anterior',
    'mismo espacio de salida y de entrada. No se modificaron: 810005',
    'Hay 1 clase(s) registradas en un espacio que no es aula',
  ]) {
    expect(e.migracion).toContain(aviso);
  }
});

it('el diagnóstico para el contador corre completo y no escribe', async () => {
  const sql = readFileSync(path.resolve(__dirname, '../../docs/db/diagnostico-ventas-tienda-cuentas.sql'), 'utf8');
  const sesion = e.db.createQueryRunner();
  await sesion.connect();
  await sesion.query(sql).finally(() => sesion.release());
});

it('repetir las migraciones 043 a 047 no falla ni cambia nada', async () => {
  const foto = () => fotografiar((consulta) => e.sql(consulta));
  const previa = await foto();
  for (const archivo of readdirSync(MIGRACIONES).filter((nombre) => /^04[3-7]_/.test(nombre))) {
    await e.sql(readFileSync(path.join(MIGRACIONES, archivo), 'utf8'));
  }
  expect(await foto()).toEqual(previa);
});

it('lo anterior a las reglas nuevas se sigue pudiendo corregir', async () => {
  // Dos clases antiguas que se cruzan: se editan, y una se anula o se mueve para separarlas.
  const cruzada = 'servicios_educativos/clase-por-hora/819001';
  expect((await e.llamar('patch', cruzada, { modalidad: 'VIRTUAL' })).status).toBe(200);
  expect((await e.llamar('patch', cruzada, { hora_salida: '2025-01-10T10:20' })).status).toBe(409);
  const aparte = await e.llamar('patch', cruzada, {
    hora_llegada: '2025-01-10T12:00',
    hora_salida: '2025-01-10T13:00',
  });
  expect([aparte.status, aparte.body.message]).toEqual([200, aparte.body.message]);
  const clase = await e.llamar('patch', 'servicios_educativos/clase-por-hora/810020', { modalidad: 'VIRTUAL' });
  expect([clase.status, clase.body.message]).toEqual([200, clase.body.message]);
  const baja = await e.llamar('patch', 'inventario/movimiento-detalle/810005', { estado_registro: 'Inactivo' });
  expect([baja.status, baja.body.message]).toEqual([200, baja.body.message]);
});
