import { spawnSync } from 'child_process';
import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';
import { Client } from 'pg';
import { crearEscuela, crearEstudiante } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { migrarHastaAntesDe } from '../etapa2/migraciones-anteriores';
import { cerrar, cerrarMeses, confirmarControl, crearPersonas, fijarHoy, GESTIONES, solicitudDeCierre } from './comun';

jest.setTimeout(300000);

const RAIZ = path.resolve(__dirname, '../..');
const PARTIDAS = path.join(RAIZ, 'docs/db/migrations/070_partidas_abiertas.sql');
const migrar = () => spawnSync('node', ['scripts/migrate-prod.js'], { cwd: RAIZ, env: process.env, encoding: 'utf8' });

let e: Entorno;
afterEach(async () => {
  jest.useRealTimers();
  await e?.cerrar();
});

/** Una clase de noviembre de Bs 100, con una parte a deber. */
async function clase(cxc: number): Promise<number> {
  const { id_tutor, id_aula, id_materia_tree } = await crearEscuela(e);
  const id_estudiante = await crearEstudiante(e);
  await e.ok('post', 'contabilidad/venta-clase/registrar-batch', {
    fecha: '2026-11-20',
    items: [
      {
        ...{ hora_ingreso: '10:00', hora_salida: '11:00', id_estudiante, id_tutor, id_aula, id_materia_tree },
        ...{ motivo_clase: 'REFORZAMIENTO', precio_unitario: 100, efectivo: 100 - cxc, cxc },
      },
    ],
  });
  return id_estudiante;
}

async function prepararCierre() {
  const { contador, direccion } = await crearPersonas(e);
  const fechas = { fecha_inicio: '2026-01-01', fecha_fin: '2026-12-31' };
  const gestion = await e.ok('post', GESTIONES, fechas, { usuario: contador });
  await cerrarMeses(e, gestion, contador);
  await confirmarControl(e, gestion, contador);
  return { gestion, contador, direccion };
}

const partidas = () =>
  e.sql(`SELECT p.id_estudiante::int, p.fecha::text, p.id_transaccion::int, p.importe, p.saldo
    FROM contabilidad.partida_abierta p WHERE p.entidad_tipo = 'ESTUDIANTE_CXC' ORDER BY p.id_partida`);

it('con una clase abierta dentro de la gestión no se cierra, ni con SQL directo', async () => {
  fijarHoy('2027-01-15T10:00:00-04:00');
  e = await crearEntorno('gestion_deudas');
  await clase(80);
  const { gestion, contador } = await prepararCierre();
  const abrir = (llegada: string) =>
    e.sql(
      `INSERT INTO servicios_educativos.clase_por_hora (id_estudiante, id_tutor, id_aula, id_materia_tree, hora_llegada, motivo, modalidad, estado_operativo)
       SELECT id_estudiante, id_tutor, id_aula, id_materia_tree, $1::timestamp, 'APOYO', 'PRESENCIAL', 'ABIERTA'
         FROM servicios_educativos.clase_por_hora ORDER BY id_clase LIMIT 1 RETURNING id_clase`,
      [llegada],
    );
  const [{ id_clase }] = await abrir('2026-12-31 23:30');
  const intento = await e.llamar('post', `${GESTIONES}/${gestion.id}/cerrar`, await solicitudDeCierre(e, gestion), {
    usuario: contador,
    clave: 'cerrar-con-clase-abierta',
  });
  expect([intento.status, intento.body.error.code]).toEqual([409, 'CONTROL_PENDIENTE']);
  expect(intento.body.error.puntos).toEqual([expect.objectContaining({ codigo: 'CLASES_ABIERTAS', cantidad: 1 })]);
  await e.sql(
    `UPDATE contabilidad.periodo_contable SET estado = 'CERRADO', fecha_cierre = now(), id_usuario_cierre = 1 WHERE codigo = '2026-12'`,
  );
  await expect(
    e.sql(`UPDATE contabilidad.gestion_contable SET estado = 'CERRADA' WHERE id_gestion = $1`, [gestion.id]),
  ).rejects.toThrow(/clases abiertas/);

  await e.sql(
    `UPDATE servicios_educativos.clase_por_hora SET estado_operativo = 'CERRADA', hora_salida = '2026-12-31 23:55', atraso_motivo = 'Se cerró al hacer el cierre del año', id_usuario_modificacion = 1 WHERE id_clase = $1`,
    [id_clase],
  );
  // La de enero es de la gestión siguiente: no estorba.
  await abrir('2027-01-01 00:00');
  expect((await cerrar(e, gestion, contador)).estado).toBe('VIGENTE');
});

/** Las dos ramas pueden llegar en cualquier orden, y las partidas incluso con el año ya cerrado. */
const conPartidas = existsSync(PARTIDAS) ? it : it.skip;
conPartidas.each(['070 antes que 080', '080 antes que 070', '080, se cierra el año, y después 070'])(
  'la deuda conserva su fecha original al cerrar 2026 y abrir 2027: %s',
  async (orden) => {
    fijarHoy('2027-01-15T10:00:00-04:00');
    const tarde = orden.startsWith('080, ');
    const preparar = (cliente: Client) =>
      orden.startsWith('070')
        ? migrarHastaAntesDe(cliente, '080')
        : migrarHastaAntesDe(cliente, '999', /^(0[67]|1\d)\d_/);
    e = await crearEntorno('gestion_deudas', { preparar });
    const alumno = await clase(80);
    const { gestion, contador, direccion } = await prepararCierre();
    const esperada = [{ id_estudiante: alumno, fecha: '2026-11-20', importe: '80.00', saldo: '80.00' }];
    expect(await partidas()).toMatchObject(esperada);
    const cierre = await cerrar(e, gestion, contador);
    if (tarde) {
      // La 070 recorre la historia cuando los asientos de cierre ya están en ella.
      await e.sql(`TRUNCATE contabilidad.partida_abierta CASCADE`);
      await e.sql(`DROP TRIGGER trg_solo_desde_el_mayor ON contabilidad.partida_abierta`);
      await e.sql(`DROP TRIGGER trg_solo_desde_el_mayor ON contabilidad.partida_aplicacion`);
      await e.db.transaction((manager) => manager.query(readFileSync(PARTIDAS, 'utf8')));
      expect((await partidas()).at(-1)).toMatchObject({ fecha: '2027-01-01', saldo: '80.00' });
      expect(migrar().status).toBe(0);
    }
    const despues = await partidas();
    expect(despues).toMatchObject(esperada);
    expect(despues).toHaveLength(1);
    expect(cierre.asientos.map((a: Fila) => Number(a.id_transaccion))).not.toContain(despues[0].id_transaccion);

    // Si a la cuenta se le vuelve a leer la historia, tampoco cuentan los asientos de cierre.
    await e.sql(`ALTER TABLE contabilidad.partida_abierta DISABLE TRIGGER trg_solo_desde_el_mayor`);
    await e.sql(
      `WITH fuera AS (DELETE FROM contabilidad.partida_abierta RETURNING id_cuenta) SELECT count(*) FROM fuera`,
    );
    await e.sql(
      `SELECT contabilidad.fn_partidas_reconstruir(id_cuenta) FROM contabilidad.cuenta_asignacion WHERE entidad_tipo = 'ESTUDIANTE_CXC'`,
    );
    await e.sql(`ALTER TABLE contabilidad.partida_abierta ENABLE TRIGGER trg_solo_desde_el_mayor`);
    expect(await partidas()).toEqual(despues);

    await e.ok(
      'post',
      `${GESTIONES}/${gestion.id}/reabrir`,
      { motivo: 'Corregir' },
      { usuario: direccion, clave: 'reabrir-deudas' },
    );
    expect(await partidas()).toEqual(despues);
  },
);

/** La 081 lleva su propia copia de `fn_partidas_reconstruir`: solo puede diferir en la excepción del cierre. */
(existsSync(PARTIDAS) ? it : it.skip)('la copia de la 081 sigue al día con la última de los cobros', () => {
  const carpeta = path.dirname(PARTIDAS);
  const cuerpo = (archivo: string) =>
    /CREATE OR REPLACE FUNCTION contabilidad\.fn_partidas_reconstruir[\s\S]*?END \$fn\$;/.exec(
      readFileSync(path.join(carpeta, archivo), 'utf8'),
    )?.[0];
  const originales = readdirSync(carpeta).sort().filter((a) => a < '080' && cuerpo(a)); // prettier-ignore
  const copia = cuerpo('081_numeracion_y_calculo_del_cierre.sql') ?? '';
  const excepcion = /AND NOT EXISTS \(SELECT 1 FROM contabilidad\.asiento_de_gestion g\s+WHERE [^)]*\)/;
  expect(copia).toMatch(excepcion);
  const limpio = (texto = '') => texto.replace(excepcion, '').replace(/\s+/g, ' ');
  expect(limpio(copia)).toBe(limpio(cuerpo(originales[originales.length - 1])));
});
