import { Client } from 'pg';
import { crearEstudiante } from '../etapa1/datos';
import { Fila } from '../etapa1/entorno';
import { clave, crearCurso, crearEscenario, Escenario, LUNES } from './agenda';

jest.setTimeout(240000);

/** Todos toman primero el turno de la agenda y después las filas: así nadie se espera en círculo. */
describe('Orden de los bloqueos', () => {
  let s: Escenario;
  let clases: string[];
  let curso: string;
  let conexiones: Client[];
  const datosClase = (dia: number, hora: number): Fila => {
    const fecha = new Date(Date.UTC(2027, 2, dia)).toISOString().slice(0, 10);
    return {
      ...{ id_aula: s.aula, id_estudiante: s.alumnos[0], id_tutor: s.tutorAna, id_materia_tree: s.materia },
      ...{ motivo: 'APOYO', estado_operativo: 'CERRADA' },
      ...{ hora_llegada: `${fecha}T${hora}:00:00`, hora_salida: `${fecha}T${hora + 1}:00:00` },
    };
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
    s = await crearEscenario('orden_bloqueos');
    curso = await crearCurso(s.e);
    clases = [];
    for (const hora of [10, 12, 14]) {
      const creada = await s.e.ok('post', 'servicios_educativos/clase-por-hora', datosClase(1, hora), {
        usuario: s.coordinacion,
      });
      clases.push(String(creada.id_clase));
    }
    await s.e.sql(
      `INSERT INTO servicios_educativos.clase_curso (id_clase_curso, id_curso_version, id_tutor, id_aula, fecha, hora_inicio_real, hora_fin_real)
       VALUES (5001, $1, $2, $3, $4, '16:00', '17:00')`,
      [curso, s.tutorBeto, s.aula2, LUNES],
    );
    await s.e.sql(
      `INSERT INTO servicios_educativos.feriado (id_feriado, fecha, nombre) VALUES (5001, '2027-08-06', 'Patria')`,
    );
    await s.e.sql(
      `INSERT INTO servicios_educativos.bloqueo_agenda (id_bloqueo, id_tutor, inicio, fin, motivo)
       VALUES (5001, $1, '2027-08-09 08:00', '2027-08-09 10:00', 'Viaje')`,
      [s.tutorBeto],
    );
    conexiones = await Promise.all(
      Array.from({ length: 8 }, async () => {
        const conexion = new Client({ database: String(s.e.db.options.database) });
        await conexion.connect();
        return conexion;
      }),
    );
  });
  afterAll(async () => {
    await Promise.all((conexiones ?? []).map((conexion) => conexion.end()));
    await s?.e.cerrar();
  });

  /** Con el turno tomado por otra persona, `cambio` lo espera sin haber bloqueado `fila`. */
  const pideElTurnoPrimero = async (fila: string, cambio: () => PromiseLike<unknown>) => {
    const [conTurno] = conexiones;
    await conTurno.query('BEGIN');
    await conTurno.query('SELECT servicios_educativos.fn_agenda_turno()');
    const terminado = Promise.resolve(cambio());
    let espera = false;
    for (let i = 0; i < 100 && !espera; i += 1) {
      await new Promise((seguir) => setTimeout(seguir, 20));
      // Dentro de una transacción la vista se queda con la primera foto.
      await conTurno.query('SELECT pg_stat_clear_snapshot()');
      const { rowCount } = await conTurno.query(
        `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory'`,
      );
      espera = rowCount === 1;
    }
    const libre = await conTurno.query(`SELECT 1 FROM servicios_educativos.${fila} FOR UPDATE NOWAIT`).then(
      () => true,
      () => false,
    );
    await conTurno.query('ROLLBACK');
    await terminado;
    expect({ espera, libre }).toEqual({ espera: true, libre: true });
  };

  it.each([
    ['clase_por_hora', () => `id_clase = ${clases[0]}`],
    ['clase_curso', () => `id_clase_curso = 5001`],
    ['feriado', () => `id_feriado = 5001`],
    ['bloqueo_agenda', () => `id_bloqueo = 5001`],
  ])('%s: quien espera el turno todavía no tiene la fila', (tabla, donde) =>
    pideElTurnoPrimero(`${tabla} WHERE ${donde()}`, () =>
      conexiones[1].query(
        `UPDATE servicios_educativos.${tabla} SET id_usuario_modificacion = id_usuario_modificacion WHERE ${donde()}`,
      ),
    ),
  );

  it('el tutor que cierra su clase desde la pantalla antigua, tampoco', async () => {
    const [{ id }] = await s.e.sql(
      `INSERT INTO servicios_educativos.clase_por_hora (id_aula, id_estudiante, id_tutor, id_materia_tree, motivo, hora_llegada, estado_operativo)
       VALUES ($1, $2, $3, $4, 'APOYO', LOCALTIMESTAMP(0) - interval '5 minutes', 'ABIERTA') RETURNING id_clase AS id`,
      [s.aula, s.alumnos[1], s.tutorAna, s.materia],
    );
    await pideElTurnoPrimero(`clase_por_hora WHERE id_clase = ${id}`, () =>
      s.e.llamar('put', `tutor/clases/${id}/cerrar`, {}, { usuario: s.ana }),
    );
    await s.e.sql(`DELETE FROM servicios_educativos.clase_por_hora WHERE id_clase = $1`, [id]);
  });

  it('tomar asistencia no espera el turno', async () => {
    const [conTurno] = conexiones;
    await conTurno.query('BEGIN');
    await conTurno.query('SELECT servicios_educativos.fn_agenda_turno()');
    const asistencia = { id_clase_curso: 5001, id_estudiante: s.alumnos[2], estado_asistencia: 'Asistió' };
    const respuesta = await Promise.race([
      s.e.ok('post', 'servicios_educativos/asistencia-clase-curso', asistencia, { usuario: s.administracion }),
      new Promise((seguir) => setTimeout(() => seguir('esperó'), 5000)),
    ]);
    await conTurno.query('ROLLBACK');
    expect(respuesta).toMatchObject({ estado_asistencia: 'Asistió' });
  });

  it('las mismas filas cambiadas a la vez desde ocho conexiones: ningún interbloqueo', async () => {
    const antes = await interbloqueos();
    const errores: string[] = [];
    await Promise.all(
      conexiones.map(async (conexion, i) => {
        for (let vuelta = 0; vuelta < 40; vuelta += 1) {
          const pasos = [
            `UPDATE servicios_educativos.clase_curso SET estado = estado WHERE id_clase_curso = 5001`,
            // Una que mueve la clase y otra que solo la anota: antes no tomaban el turno igual.
            `UPDATE servicios_educativos.clase_por_hora SET hora_llegada = hora_llegada + interval '1 second' WHERE id_clase = ${clases[vuelta % 3]}`,
            `UPDATE servicios_educativos.clase_por_hora SET motivo = motivo WHERE id_clase = ${clases[(vuelta + 1) % 3]}`,
            `UPDATE servicios_educativos.bloqueo_agenda SET motivo = motivo WHERE id_bloqueo = 5001`,
          ];
          try {
            await conexion.query('BEGIN');
            await conexion.query(pasos[(i + vuelta) % 4]);
            await conexion.query(pasos[(i * 3 + vuelta + 1) % 4]);
            await conexion.query('ROLLBACK');
          } catch (error) {
            errores.push((error as Error).message);
            await conexion.query('ROLLBACK');
          }
        }
      }),
    );
    expect(errores).toEqual([]);
    expect(await interbloqueos()).toBe(antes);
  });

  it('la pantalla antigua, el parte, la anulación, el curso y la importación sobre las mismas clases', async () => {
    const antes = await interbloqueos();
    const alumno = await crearEstudiante(s.e);
    const RUTA = 'servicios_educativos/clase-por-hora';
    const oficina = { usuario: s.coordinacion };
    const fila = (id_clase: string, i: number) => ({
      ...{ id_estudiante: s.alumnos[0], id_tutor: s.tutorAna, id_aula: s.aula, id_materia_tree: s.materia },
      ...{ hora_ingreso: `${10 + 2 * i}:00`, hora_salida: `${11 + 2 * i}:00`, motivo_clase: 'APOYO' },
      ...{ precio_unitario: 70, efectivo: 70, id_clase_por_hora: id_clase },
    });
    const parte = (filas: Fila[]) =>
      s.e.llamar(
        'post',
        'contabilidad/venta-clase/registrar-batch',
        { fecha: LUNES, items: filas },
        { usuario: s.contador, clave: clave() },
      );
    const estados: number[] = [];
    for (let ronda = 0; ronda < 6; ronda += 1) {
      const filas = clases.map(fila);
      const cobro = await parte(filas);
      expect(cobro.status).toBe(201);
      const ventas = await s.e.sql(
        `SELECT id_transaccion AS id FROM contabilidad.transaccion_venta WHERE id_clase_por_hora = ANY ($1::bigint[]) AND estado_documento = 'CONTABILIZADO'`,
        [clases],
      );
      const editar = (id: string) =>
        s.e.llamar('patch', `${RUTA}/${id}`, { motivo: ronda % 2 ? 'APOYO' : 'EXAMEN' }, oficina);
      const respuestas = await Promise.all([
        ...ventas.map(({ id }) =>
          s.e.llamar(
            'post',
            `contabilidad/venta/${id}/anular`,
            { motivo: 'Prueba de bloqueos' },
            { usuario: s.contador, clave: clave() },
          ),
        ),
        ...[...clases, ...[...clases].reverse()].map(editar),
        parte([...filas].reverse()),
        parte(filas),
        s.e.llamar(
          'post',
          `${RUTA}/batch/process`,
          {
            mode: 'create',
            items: [8, 12, 16].map((hora) => ({ ...datosClase(3 + ronda, hora), id_estudiante: alumno })),
          },
          oficina,
        ),
        ...[1, 2].map((n) =>
          s.e.llamar(
            'patch',
            'servicios_educativos/clase-curso/5001',
            { numero_sesion: ronda + n },
            { usuario: s.administracion },
          ),
        ),
      ]);
      estados.push(...respuestas.map(({ status }) => status));
      expect(respuestas.filter(({ status, body }) => status >= 500 || body.error?.code === 'REINTENTAR')).toEqual([]);
      const vigentes = await s.e.sql(
        `SELECT id_transaccion AS id FROM contabilidad.transaccion_venta WHERE id_clase_por_hora = ANY ($1::bigint[]) AND estado_documento = 'CONTABILIZADO'`,
        [clases],
      );
      for (const { id } of vigentes) {
        await s.e.ok(
          'post',
          `contabilidad/venta/${id}/anular`,
          { motivo: 'Limpieza' },
          { usuario: s.contador, clave: clave() },
        );
      }
    }
    expect(new Set(estados).has(200)).toBe(true);
    expect(await interbloqueos()).toBe(antes);
  });
});
