import { readFileSync } from 'fs';
import path from 'path';
import { Client } from 'pg';
import { PERMISOS } from '../../src/common/permisos/permisos.catalogo';
import { leerCuentaDeAcceso } from '../../src/common/permisos/permisos-efectivos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { migrarHastaAntesDe } from './migraciones-anteriores';

jest.setTimeout(240000);

const REABRIR = 'CONTABILIDAD.PERIODO.REABRIR';
const LIBRO = 'CONTABILIDAD.TRANSACCION.READ';
const PERSONALIZADO = 990001;
const CAJERO = 990005;
const DIRECTO = 990002;
const HOMONIMO = 990003;
const NEGADO = 990004;

let e: Entorno;
/** Permisos en vigor de cada usuario antes de migrar. */
const antes = new Map<number, Set<string>>();
let asignaciones: Fila[];

const LEER_ASIGNACIONES = `
  SELECT 'rol' AS tipo, id_rol AS a, id_permiso AS b, true AS permitido FROM seguridad.rol_permiso
  UNION ALL SELECT 'usuario', id_persona, id_permiso, permitido FROM seguridad.usuario_permiso
  UNION ALL SELECT 'usuario_rol', id_persona, id_rol, true FROM seguridad.usuario_rol`;

async function datosAnteriores(cliente: Client): Promise<void> {
  await cliente.query(`
    INSERT INTO seguridad.rol (codigo, nombre) VALUES ('ROL_PROPIO', 'Rol de la instalación');
    INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
      SELECT r.id_rol, p.id_permiso FROM seguridad.rol r, seguridad.permiso p
       WHERE r.codigo = 'ROL_PROPIO'
         AND p.codigo IN ('INFRA.SUCURSAL.VER', 'PERSONA.ESTUDIANTES.VER', 'CONTABILIDAD.CUENTA.READ');
    INSERT INTO persona.persona (id_persona, nombres) VALUES (${PERSONALIZADO}, 'Uno'), (${DIRECTO}, 'Dos'), (${HOMONIMO}, 'Tres'), (${NEGADO}, 'Cuatro'), (${CAJERO}, 'Cinco');
    INSERT INTO persona.persona_usuario (id_persona, nombre_usuario, contrasena_hash)
      VALUES (${PERSONALIZADO}, 'prueba.uno', 'x'), (${DIRECTO}, 'prueba.dos', 'x'),
             (${HOMONIMO}, 'prueba.tres', 'x'), (${NEGADO}, 'prueba.cuatro', 'x'),
             (${CAJERO}, 'prueba.cinco', 'x');
    INSERT INTO seguridad.rol (codigo, nombre) VALUES ('DIRECCION', 'Dirección de sede'), ('ADMINISTRACION', 'Recepción');
    INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
      SELECT r.id_rol, p.id_permiso FROM seguridad.rol r, seguridad.permiso p
       WHERE r.codigo IN ('DIRECCION', 'ADMINISTRACION') AND p.codigo = 'INVENTARIO.BIEN.READ';
    INSERT INTO seguridad.usuario_rol (id_persona, id_rol)
      SELECT ${PERSONALIZADO}, id_rol FROM seguridad.rol WHERE codigo = 'ROL_PROPIO'
      UNION ALL SELECT ${DIRECTO}, id_rol FROM seguridad.rol WHERE codigo = 'CONTADOR'
      UNION ALL SELECT ${HOMONIMO}, id_rol FROM seguridad.rol WHERE codigo IN ('DIRECCION', 'ADMINISTRACION')
      UNION ALL SELECT ${CAJERO}, id_rol FROM seguridad.rol WHERE codigo = 'CAJERO'
      UNION ALL SELECT ${NEGADO}, id_rol FROM seguridad.rol WHERE codigo = 'ADMIN_GENERAL';
    INSERT INTO seguridad.usuario_permiso (id_persona, id_permiso, permitido)
      SELECT ${NEGADO}, id_permiso, false FROM seguridad.permiso
       WHERE codigo IN ('PERSONA.PERSONAS.EXPORTAR', 'SISTEMA.USUARIOS.DESACTIVAR', 'SISTEMA.ROLES.CREAR');
    INSERT INTO seguridad.usuario_permiso (id_persona, id_permiso, permitido)
      SELECT ${DIRECTO}, id_permiso, codigo <> 'CONTAB.TRANSACCION.ANULAR' FROM seguridad.permiso
       WHERE codigo IN ('INFRA.TIENDA.VER', 'PERSONA.PADRES.VER', 'CONTAB.TRANSACCION.ANULAR')`);
}

beforeAll(async () => {
  e = await crearEntorno('catalogo_anterior', {
    preparar: async (cliente) => {
      await migrarHastaAntesDe(cliente, '050');
      await datosAnteriores(cliente);
      const consultable = { query: async (sql: string, v?: unknown[]) => (await cliente.query(sql, v)).rows } as never;
      const { rows } = await cliente.query('SELECT id_persona FROM persona.persona_usuario');
      for (const { id_persona: id } of rows) {
        antes.set(Number(id), new Set((await leerCuentaDeAcceso(consultable, id)).permisos));
      }
      asignaciones = (await cliente.query(LEER_ASIGNACIONES)).rows;
    },
  });
});
afterAll(() => e?.cerrar());

const permisosDe = async (id: number) => (await leerCuentaDeAcceso(e.db, id)).permisos;

it('nadie pierde un permiso que funcionara, salvo reabrir y el cajero la lectura del libro', async () => {
  expect(antes.size).toBeGreaterThanOrEqual(5);
  for (const [id, previos] of antes) {
    const ahora = await permisosDe(id);
    const negado = id === DIRECTO ? ['CONTABILIDAD.TRANSACCION.REVERT'] : id === CAJERO ? [LIBRO] : [];
    const perdidos = [...previos].filter((codigo) => PERMISOS.has(codigo) && !ahora.has(codigo));
    expect([id, perdidos.filter((codigo) => codigo !== REABRIR && !negado.includes(codigo))]).toEqual([id, []]);
  }
});

it('los tres usuarios de la instalación conservan sus roles y su marca', async () => {
  const filas = await e.sql(
    `SELECT u.nombre_usuario, u.es_super_usuario, array_agg(r.codigo::text ORDER BY r.codigo) AS roles
       FROM persona.persona_usuario u JOIN seguridad.usuario_rol ur USING (id_persona) JOIN seguridad.rol r USING (id_rol)
      WHERE u.id_persona <> ALL ($1::bigint[]) GROUP BY 1, 2 ORDER BY 1`,
    [[PERSONALIZADO, DIRECTO, HOMONIMO, NEGADO, CAJERO]],
  );
  expect(filas.map((f) => [f.es_super_usuario, f.roles])).toEqual([
    [true, ['ADMIN_GENERAL', 'SUPER_ADMIN']],
    [false, ['CONTADOR', 'CONTADOR_GENERAL', 'REPORTERIA_CONTABLE']],
    [true, ['ADMIN_GENERAL', 'SUPER_ADMIN']],
  ]);
});

it('ninguna asignación anterior se borra, salvo reabrir y la lectura del libro al cajero', async () => {
  const clave = (f: Fila) => `${f.tipo}/${f.a}/${f.b}/${f.permitido}`;
  const ahora = new Set((await e.sql(LEER_ASIGNACIONES)).map(clave));
  const faltan = asignaciones.filter((f) => !ahora.has(clave(f)));
  const [{ reabrir, libro, cajero }] = await e.sql(
    `SELECT (SELECT id_permiso FROM seguridad.permiso WHERE codigo = $1) AS reabrir,
            (SELECT id_permiso FROM seguridad.permiso WHERE codigo = $2) AS libro,
            (SELECT id_rol FROM seguridad.rol WHERE codigo = 'CAJERO') AS cajero`,
    [REABRIR, LIBRO],
  );
  const inesperadas = faltan.filter((f) => f.tipo !== 'rol' || (f.b !== reabrir && !(f.b === libro && f.a === cajero)));
  expect(inesperadas).toEqual([]);
  expect((await permisosDe(CAJERO)).has('CAJA.MIS_VENTAS.VER')).toBe(true);
});

it('traduce lo personalizado; lo que abriría datos personales queda por decidir y anotado', async () => {
  const propio = await permisosDe(PERSONALIZADO);
  expect([...propio].sort()).toEqual(['CONTABILIDAD.CUENTA.READ', 'INFRAESTRUCTURA.SUCURSAL.READ']);
  const directo = await permisosDe(DIRECTO);
  expect(directo.has('INFRAESTRUCTURA.TIENDA.READ')).toBe(true);
  expect(directo.has('PERSONAS.PERSONA_PADRE.READ')).toBe(false);
  // Una negación escrita con el código antiguo se respeta con el vigente.
  expect(directo.has('CONTABILIDAD.TRANSACCION.REVERT')).toBe(false);
  const notas = await e.sql(
    `SELECT detalle->>'codigo_antiguo' AS codigo FROM seguridad.auditoria WHERE accion = 'PERMISO_SIN_TRADUCIR' ORDER BY 1`,
  );
  expect(notas.map(({ codigo }) => codigo)).toEqual([
    'PERSONA.ESTUDIANTES.VER',
    'PERSONA.PADRES.VER',
    'PERSONA.PERSONAS.EXPORTAR',
    'SISTEMA.ROLES.CREAR',
    'SISTEMA.USUARIOS.DESACTIVAR',
  ]);
});

it('un rol propio que se llamaba igual que uno nuevo no gana su alcance', async () => {
  expect([...(await permisosDe(HOMONIMO))]).toEqual(['INVENTARIO.BIEN.READ']);
  const filas = await e.sql(`SELECT codigo, clase, nombre FROM seguridad.rol WHERE codigo ~ '_PROPIO_' ORDER BY 1`);
  expect(filas.map(({ clase, nombre }) => [clase, nombre])).toEqual([
    ['PERSONALIZADO', 'Recepción'],
    ['PERSONALIZADO', 'Dirección de sede'],
  ]);
  expect(e.migracion).toContain('Ya existía un rol DIRECCION');
});

it('repetir las migraciones no cambia nada', async () => {
  const foto = async () => [
    await e.sql(`${LEER_ASIGNACIONES} ORDER BY 1, 2, 3`),
    await e.sql('SELECT id_permiso, codigo, descripcion, estado_registro FROM seguridad.permiso ORDER BY 1'),
    await e.sql('SELECT id_rol, codigo, clase FROM seguridad.rol ORDER BY 1'),
  ];
  const primera = await foto();
  for (const archivo of [
    '050_auditoria.sql',
    '051_catalogo_unico_de_permisos.sql',
    '052_tutor_y_sus_estudiantes.sql',
    '053_identidad_de_acceso_unica.sql',
    '054_mi_caja.sql',
    '056_permisos_del_cierre_de_caja.sql',
    '057_vigencia_de_la_asignacion.sql',
    '060_agenda_reglas_y_disponibilidad.sql',
    '061_citas.sql',
    '062_agenda_sin_choques.sql',
    '063_permisos_de_la_agenda.sql',
    '064_una_clase_un_registro.sql',
    // La 055 y la 065 no: sus vistas las ampliaron después la 071 y la 073, y volver atrás las recortaría.
    '076_permisos_de_cobros.sql',
    '080_gestion_contable.sql',
    '081_numeracion_y_calculo_del_cierre.sql',
    '082_control_del_cierre.sql',
    '083_permisos_de_la_gestion.sql',
    '084_conciliacion_bancaria.sql',
    '085_reglas_de_la_conciliacion.sql',
    '086_permisos_de_la_conciliacion.sql',
    '087_banco_y_lotes_de_la_conciliacion.sql',
    '106_cobro_unico.sql',
    '107_lo_cobrado_sin_revisar.sql',
    '108_cierre_y_cuadre_de_los_cobros.sql',
    '109_permisos_del_cobro_unico.sql',
    '114_quedar_debiendo.sql',
    '115_seguimiento_de_cobranza.sql',
    '116_permisos_de_cobranza.sql',
  ]) {
    const sql = readFileSync(path.resolve(__dirname, '../../docs/db/migrations', archivo), 'utf8');
    await e.db.transaction((manager) => manager.query(sql));
  }
  expect(await foto()).toEqual(primera);
});
