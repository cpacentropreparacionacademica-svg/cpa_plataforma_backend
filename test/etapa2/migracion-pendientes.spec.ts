import { spawn } from 'child_process';
import path from 'path';
import { Client } from 'pg';
import { hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';
import { crearEntorno, Entorno } from '../etapa1/entorno';
import { migrarHastaAntesDe } from './migraciones-anteriores';

jest.setTimeout(240000);

const [CAJERO, TUTOR, ALUMNO] = [990011, 990012, 990013];
let e: Entorno;
let esperaba = false;

const espera = async (cliente: Client) => {
  // Dentro de una transacción la vista se queda con la primera foto.
  await cliente.query('SELECT pg_stat_clear_snapshot()');
  return cliente.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
    AND application_name = 'cpa-schema-migrator' AND wait_event_type = 'Lock'`);
};

/** Una venta a medio escribir en el momento de migrar: asiento primero, cabecera después. */
async function ventaEnCurso(cliente: Client, durante: () => Promise<unknown>): Promise<void> {
  await cliente.query('BEGIN');
  const { rows } = await cliente.query(
    `INSERT INTO contabilidad.transaccion (tipo_transaccion, sub_tipo_transaccion, fecha_transaccion, glosa, id_usuario_creador)
     VALUES ('VENTA', 'VENTA_PRODUCTO_TIENDA', CURRENT_DATE, 'Venta anterior', ${CAJERO}) RETURNING id_transaccion`,
  );
  await durante();
  await cliente.query(
    `INSERT INTO contabilidad.transaccion_venta (id_transaccion, id_tienda, fecha_venta, cantidad_total, monto_subtotal,
       monto_total, monto_efectivo, monto_qr)
     SELECT $1, min(id_tienda), CURRENT_DATE, 1, 15, 15, 15, 0 FROM infraestructura.tienda`,
    [rows[0].id_transaccion],
  );
  await cliente.query(`SET LOCAL session_replication_role = 'replica'`);
  await cliente.query('COMMIT');
}

beforeAll(async () => {
  e = await crearEntorno('pendientes', {
    preparar: async (cliente) => {
      await cliente.query(`SET timezone = 'America/La_Paz'`);
      await migrarHastaAntesDe(cliente, '055');
      await cliente.query(`
        INSERT INTO persona.persona (id_persona, nombres) VALUES (${CAJERO}, 'Cajero'), (${TUTOR}, 'Tutor'), (${ALUMNO}, 'Alumno');
        INSERT INTO persona.persona_estudiante (id_persona, tipo, carrera, anio_ingreso) VALUES (${ALUMNO}, 'UNIVERSITARIO', 'Derecho', 2025);
        INSERT INTO persona.persona_tutor (id_tutor, id_persona, pago_por_hora, nivel_experiencia, tipo_estudiante_especialidad)
          OVERRIDING SYSTEM VALUE VALUES (${TUTOR}, ${TUTOR}, 45, 'SENIOR', 'UNIVERSITARIO');
        INSERT INTO servicios_educativos.tutor_estudiante (id_tutor, id_estudiante, vigente_hasta)
          VALUES (${TUTOR}, ${ALUMNO}, CURRENT_DATE);
        INSERT INTO seguridad.permiso (codigo, descripcion, modulo) VALUES ('CAJA.CIERRES.VER', 'Uno de la instalación', 'CAJA');`);
      const base = (await cliente.query('SELECT current_database() AS base')).rows[0].base as string;
      let migracion: Promise<number | null> | undefined;
      await ventaEnCurso(cliente, async () => {
        const proceso = spawn('node', ['scripts/migrate-prod.js'], {
          cwd: path.resolve(__dirname, '../..'),
          env: { ...process.env, PGDATABASE: base },
          stdio: 'ignore',
        });
        migracion = new Promise((resolver) => proceso.on('close', resolver));
        for (let i = 0; i < 200 && !esperaba; i += 1) {
          esperaba = (await espera(cliente)).rows.length > 0;
          await new Promise((seguir) => setTimeout(seguir, 50));
        }
      });
      if ((await migracion) !== 0) throw new Error('La migración falló con una venta en curso.');
    },
  });
});
afterAll(() => e?.cerrar());

it('la migración espera a la venta en curso y esa venta se puede cerrar', async () => {
  expect(esperaba).toBe(true);
  const { cajas } = await e.ok('get', 'caja/cierres/dia', undefined, { usuario: CAJERO });
  expect([cajas.length, cajas[0].ventas, cajas[0].id_cierre]).toEqual([1, 1, null]);
  const cierre = await e.ok('post', 'caja/cierres', { efectivo_contado: 15 }, { usuario: CAJERO });
  expect([cierre.fecha, Number(cierre.diferencia)]).toEqual([hoyLaPaz(), 0]);
});

it('no cambia las asignaciones que ya existían', async () => {
  const [fila] = await e.sql(
    `SELECT vigente_hasta = CURRENT_DATE AS hoy, estado_registro FROM servicios_educativos.tutor_estudiante WHERE id_tutor = $1`,
    [TUTOR],
  );
  expect(fila).toEqual({ hoy: true, estado_registro: 'Activo' });
});

it('un permiso propio con el mismo código no gana la función nueva', async () => {
  const filas = await e.sql(
    `SELECT codigo, descripcion FROM seguridad.permiso WHERE codigo LIKE 'CAJA.CIERRES.VER%' ORDER BY 1`,
  );
  expect(filas).toEqual([
    { codigo: 'CAJA.CIERRES.VER', descripcion: 'Ver los cierres de caja de todos' },
    { codigo: expect.stringMatching(/_PROPIO_\d+$/), descripcion: 'Uno de la instalación' },
  ]);
});
