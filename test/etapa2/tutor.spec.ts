import { celdaCsv } from '../../src/common/propiedad/recurso-propio.service';
import { hoyLaPaz } from '../../src/common/utils/fecha-negocio.util';
import { crearEscuela, crearEstudiante, unico } from '../etapa1/datos';
import { crearEntorno, Entorno, Fila } from '../etapa1/entorno';
import { crearUsuario } from './personas';

jest.setTimeout(180000);

let e: Entorno;
let sinFicha: number;
interface Tutor {
  usuario: number;
  id_tutor: number;
  alumno: number;
  clase: number;
  curso: number;
  claseCurso: number;
  pago: number;
}
let ana: Tutor;
let beto: Tutor;

async function crearTutor(): Promise<Tutor> {
  const escuela = await crearEscuela(e);
  const [ficha] = await e.sql('SELECT id_persona FROM persona.persona_tutor WHERE id_tutor = $1', [escuela.id_tutor]);
  const usuario = await crearUsuario(e, ['TUTOR_DOCENTE'], { idPersona: Number(ficha.id_persona) });
  const alumno = await crearEstudiante(e);
  await e.sql(`UPDATE persona.persona SET nombres = $2, telefono = '70000000', email = $3 WHERE id_persona = $1`, [
    alumno,
    unico('Alumno'),
    `${unico('correo')}@example.invalid`,
  ]);
  const una = async (sql: string, valores: unknown[]) => Number(Object.values((await e.sql(sql, valores))[0])[0]);
  const clase = await una(
    `INSERT INTO servicios_educativos.clase_por_hora
       (id_aula, id_estudiante, id_tutor, id_materia_tree, hora_llegada, motivo, modalidad, estado_operativo)
     VALUES ($1, $2, $3, $4, date_trunc('day', LOCALTIMESTAMP), 'APOYO', 'PRESENCIAL', 'ABIERTA') RETURNING id_clase`,
    [escuela.id_aula, alumno, escuela.id_tutor, escuela.id_materia_tree],
  );
  await e.sql(
    `INSERT INTO contabilidad.venta_clase_registro
       (fecha, id_estudiante, id_tutor, monto_total, monto_efectivo, situacion_base, estado_proceso, id_clase_por_hora)
     VALUES (CURRENT_DATE, $1, $2, 80, 80, 'PAGADO', 'REGISTRADO', $3)`,
    [alumno, escuela.id_tutor, clase],
  );
  const producto = await una(`SELECT id_producto_educativo FROM servicios_educativos.producto_educativo LIMIT 1`, []);
  const horario = await una(
    `INSERT INTO servicios_educativos.horarios (hora_inicio_lunes, hora_fin_lunes)
     VALUES ('08:00', '10:00') RETURNING id_horario`,
    [],
  );
  const curso = await una(
    `INSERT INTO servicios_educativos.curso_version (id_producto_educativo, nombre_version, id_horario)
     VALUES ($1, $2, $3) RETURNING id_curso_version`,
    [producto, unico('Curso'), horario],
  );
  const claseCurso = await una(
    `INSERT INTO servicios_educativos.clase_curso
       (id_curso_version, id_tutor, fecha, hora_inicio_real, hora_fin_real, estado)
     VALUES ($1, $2, CURRENT_DATE, '08:00', '10:00', 'Programada') RETURNING id_clase_curso`,
    [curso, escuela.id_tutor],
  );
  await e.sql(
    `INSERT INTO servicios_educativos.inscripcion_curso (id_curso_version, id_estudiante, fecha_inscripcion, estado)
     VALUES ($1, $2, CURRENT_DATE, 'ACTIVA')`,
    [curso, alumno],
  );
  const pago = await una(
    `INSERT INTO contabilidad.pago_tutor (id_tutor, periodo_inicio, periodo_fin, estado_pago, subtotal, ajustes, total)
     VALUES ($1, CURRENT_DATE - 7, CURRENT_DATE, 'APROBADO', 90, 0, 90) RETURNING id_pago_tutor`,
    [escuela.id_tutor],
  );
  return { usuario, id_tutor: escuela.id_tutor, alumno, clase, curso, claseCurso, pago };
}

beforeAll(async () => {
  e = await crearEntorno('tutor', { permisosReales: true });
  ana = await crearTutor();
  beto = await crearTutor();
  sinFicha = await crearUsuario(e, ['TUTOR_DOCENTE']);
});
afterAll(() => e?.cerrar());

const leer = (ruta: string, usuario: number) => e.llamar('get', `tutor/${ruta}`, undefined, { usuario });

const RECURSOS: Array<[ruta: string, llave: string, propio: (t: Tutor) => number]> = [
  ['clases', 'id_clase', (t) => t.clase],
  ['clases-curso', 'id_clase_curso', (t) => t.claseCurso],
  ['horarios', 'id_curso_version', (t) => t.curso],
  ['estudiantes', 'id_estudiante', (t) => t.alumno],
  ['pagos', 'id_pago_tutor', (t) => t.pago],
];

describe('Solo lo mío', () => {
  it.each(RECURSOS)('%s: lista, conteo y detalle son solo los propios', async (ruta, llave, propio) => {
    for (const [mio, ajeno] of [
      [ana, beto],
      [beto, ana],
    ]) {
      const { status, body } = await leer(ruta, mio.usuario);
      expect([status, body.total]).toEqual([200, 1]);
      expect(body.data.map((fila: Fila) => Number(fila[llave]))).toEqual([propio(mio)]);
      expect((await leer(`${ruta}/${propio(mio)}`, mio.usuario)).status).toBe(200);
      const negada = await leer(`${ruta}/${propio(ajeno)}`, mio.usuario);
      const inexistente = await leer(`${ruta}/999999999`, mio.usuario);
      expect([negada.status, inexistente.status]).toEqual([404, 404]);
      expect(negada.body.message).toBe(inexistente.body.message);
    }
  });

  it('decir otro tutor en la consulta es un error, no un atajo', async () => {
    for (const [ruta] of RECURSOS) {
      for (const parametro of ['id_tutor', 'id_persona', 'constructor']) {
        expect((await leer(`${ruta}?${parametro}=${beto.id_tutor}`, ana.usuario)).status).toBe(400);
      }
    }
    expect((await leer(`clases?estado=ABIERTA&estado=CERRADA`, ana.usuario)).status).toBe(400);
  });

  it('búsqueda, filtros, resumen, exportación y relaciones no asoman lo ajeno', async () => {
    const [alumno] = await e.sql('SELECT nombres FROM persona.persona WHERE id_persona = $1', [beto.alumno]);
    for (const ruta of [`clases?search=${alumno.nombres}`, `estudiantes?search=${alumno.nombres}`]) {
      expect((await leer(ruta, ana.usuario)).body.total).toBe(0);
      expect((await leer(ruta, beto.usuario)).body.total).toBe(1);
    }
    expect((await leer(`clases?id_estudiante=${beto.alumno}`, ana.usuario)).body.total).toBe(0);
    expect((await leer('resumen', ana.usuario)).body.data).toEqual({
      clases_hoy: 1,
      clases_abiertas: 1,
      clases_cerradas_mes: 0,
      clases_curso_hoy: 1,
      estudiantes: 1,
      pagos_por_cobrar: 1,
    });
    const csv = await leer('clases/exportar', ana.usuario);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text.trim().split('\r\n')).toHaveLength(2);
    expect(csv.text).not.toContain(alumno.nombres);
    expect((await leer(`clases-curso/${beto.claseCurso}/asistencia`, ana.usuario)).status).toBe(404);
  });

  it('del estudiante salen el nombre, las materias, el precio y el saldo; nada más', async () => {
    const { data } = (await leer(`estudiantes/${ana.alumno}`, ana.usuario)).body;
    expect(Object.keys(data).sort()).toEqual([
      'id',
      'id_estudiante',
      'materias',
      'nombre',
      'precio_ultima_clase',
      'saldo_paquete',
      'saldo_paquete_minutos',
    ]);
    expect([Number(data.precio_ultima_clase), Number(data.saldo_paquete), data.materias.length]).toEqual([80, 0, 1]);
  });

  it('el tutor no entra al resto del sistema', async () => {
    for (const ruta of [
      'personas/estudiante',
      'servicios_educativos/clase-por-hora',
      'contabilidad/pago-tutor',
      'contabilidad/reportes/libro-diario',
      'personas/selector?tipo=estudiante',
      'auditoria',
    ]) {
      expect([ruta, (await e.llamar('get', ruta, undefined, { usuario: ana.usuario })).status]).toEqual([ruta, 403]);
    }
  });

  it('sin ficha de tutor no hay «lo mío», ni siquiera para un superusuario', async () => {
    const superusuario = await crearUsuario(e, [], { superUsuario: true });
    for (const usuario of [sinFicha, superusuario]) {
      const { status, body } = await leer('clases', usuario);
      expect([status, body.error.code]).toEqual([403, 'SIN_FICHA_TUTOR']);
    }
  });

  it('un pago en borrador todavía no se muestra', async () => {
    await e.sql(
      `INSERT INTO contabilidad.pago_tutor (id_tutor, periodo_inicio, estado_pago, subtotal, ajustes, total)
       VALUES ($1, CURRENT_DATE, 'BORRADOR', 10, 0, 10)`,
      [ana.id_tutor],
    );
    expect((await leer('pagos', ana.usuario)).body.total).toBe(1);
  });

  it('coordinación asigna un estudiante y el tutor lo ve sin haberle dado clases', async () => {
    const coordinacion = { usuario: await crearUsuario(e, ['COORDINADOR_ACADEMICO']) };
    const nuevo = await crearEstudiante(e);
    expect((await leer(`estudiantes/${nuevo}`, ana.usuario)).status).toBe(404);
    const cuerpo = { id_tutor: ana.id_tutor, id_estudiante: nuevo };
    const fila = await e.ok('post', 'servicios_educativos/tutor-estudiante', cuerpo, coordinacion);
    expect((await e.llamar('post', 'servicios_educativos/tutor-estudiante', cuerpo, coordinacion)).status).toBe(409);
    expect((await leer(`estudiantes/${nuevo}`, ana.usuario)).status).toBe(200);
    expect((await leer(`estudiantes/${nuevo}`, beto.usuario)).status).toBe(404);
    const baja = { estado_registro: 'Inactivo' };
    await e.ok('patch', `servicios_educativos/tutor-estudiante/${fila.id_tutor_estudiante}`, baja, coordinacion);
    expect((await leer(`estudiantes/${nuevo}`, ana.usuario)).status).toBe(404);
  });

  it('terminar hoy la asignación quita al estudiante desde ya, y se puede volver a asignar', async () => {
    const coordinacion = { usuario: await crearUsuario(e, ['COORDINADOR_ACADEMICO']) };
    const nuevo = await crearEstudiante(e);
    const asignar = (extra: object = {}) =>
      e.llamar(
        'post',
        'servicios_educativos/tutor-estudiante',
        { id_tutor: ana.id_tutor, id_estudiante: nuevo, ...extra },
        coordinacion,
      );
    const loVe = async () => (await leer(`estudiantes/${nuevo}`, ana.usuario)).status === 200;
    const dia = (mas: number) => hoyLaPaz(new Date(Date.now() + mas * 24 * 60 * 60 * 1000));
    const { id_tutor_estudiante: id } = (await asignar()).body.data;
    const terminar = (vigente_hasta: string) =>
      e.llamar('patch', `servicios_educativos/tutor-estudiante/${id}`, { vigente_hasta }, coordinacion);

    expect((await terminar(dia(1))).status).toBe(200);
    expect(await loVe()).toBe(true);
    const cruzada = await asignar();
    expect([cruzada.status, cruzada.body.error.code]).toEqual([409, 'DUPLICADO']);
    expect((await terminar(dia(0))).status).toBe(200);
    expect(await loVe()).toBe(false);

    const nuevas = await Promise.all([asignar(), asignar(), asignar()]);
    expect(nuevas.map(({ status }) => status).sort()).toEqual([201, 409, 409]);
    expect(await loVe()).toBe(true);
    // Reactivar o alargar la anterior la cruzaría con la vigente.
    expect((await terminar(dia(5))).status).toBe(409);
  });
});

describe('Escribir solo en lo mío', () => {
  const poner = (ruta: string, usuario: number, cuerpo: object = {}) =>
    e.llamar('put', `tutor/${ruta}`, cuerpo, { usuario });

  it('asistencia: propia sí, ajena 404, y un estudiante de otro curso también 404', async () => {
    const marca = (id: number, extra = {}) => ({
      asistencias: [{ id_estudiante: id, estado_asistencia: 'Asistió', ...extra }],
    });
    const ruta = `clases-curso/${ana.claseCurso}/asistencia`;
    expect((await poner(ruta, beto.usuario, marca(ana.alumno))).status).toBe(404);
    expect((await poner(ruta, ana.usuario, marca(beto.alumno))).status).toBe(404);
    expect((await poner(ruta, ana.usuario, marca(ana.alumno, { id_tutor: beto.id_tutor }))).status).toBe(400);
    expect((await e.sql('SELECT 1 FROM servicios_educativos.asistencia_clase_curso')).length).toBe(0);
    for (let i = 0; i < 2; i += 1) {
      const { status, body } = await poner(ruta, ana.usuario, marca(ana.alumno));
      expect([status, body.data[0].estado_asistencia]).toEqual([200, 'Asistió']);
    }
    expect((await e.sql('SELECT 1 FROM servicios_educativos.asistencia_clase_curso')).length).toBe(1);
  });

  it('cierra su clase una sola vez, con la hora del servidor', async () => {
    expect((await poner(`clases/${ana.clase}/cerrar`, beto.usuario)).status).toBe(404);
    const estados = await Promise.all([1, 2, 3].map(() => poner(`clases/${ana.clase}/cerrar`, ana.usuario)));
    expect(estados.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
    const [clase] = await e.sql(
      `SELECT estado_operativo, hora_salida <= LOCALTIMESTAMP + interval '1 second' AS ya
         FROM servicios_educativos.clase_por_hora WHERE id_clase = $1`,
      [ana.clase],
    );
    expect(clase).toEqual({ estado_operativo: 'CERRADA', ya: true });
  });

  it('una clase olvidada de otro día la corrige coordinación', async () => {
    await e.sql(
      `UPDATE servicios_educativos.clase_por_hora SET hora_llegada = hora_llegada - interval '1 day' WHERE id_clase = $1`,
      [beto.clase],
    );
    const { status, body } = await poner(`clases/${beto.clase}/cerrar`, beto.usuario);
    expect([status, body.error.code]).toEqual([409, 'CLASE_FUERA_DE_FECHA']);
  });
});

it('el CSV no ejecuta fórmulas al abrirse', () => {
  expect(celdaCsv('=1+1')).toBe(`"'=1+1"`);
  expect([celdaCsv('-5.00'), celdaCsv('di "hola"'), celdaCsv(null)]).toEqual(['"-5.00"', '"di ""hola"""', '']);
});
