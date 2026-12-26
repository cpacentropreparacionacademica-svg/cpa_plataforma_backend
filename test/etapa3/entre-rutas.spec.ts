import { Fila } from '../etapa1/entorno';
import { clave, crearCurso, crearEscenario, Escenario, LUNES, pago } from './agenda';

jest.setTimeout(240000);

/** Mover, cancelar, reactivar y deshacer en medio no abren un camino para anotar la clase dos veces. */
describe('La misma clase por la agenda, el parte, la ruta antigua, el curso y la importación', () => {
  let s: Escenario;
  beforeAll(async () => {
    s = await crearEscenario('entre_rutas');
  });
  afterAll(() => s?.e.cerrar());
  // Lo cobrado no se borra: cada prueba usa su propio día.
  let dia = LUNES;
  let numero = 0;
  beforeEach(async () => {
    await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion CASCADE`);
    siguienteDia();
    await s.reloj(`${dia}T08:00:00`);
  });
  const siguienteDia = () => {
    numero += 1;
    dia = new Date(Date.UTC(2027, 2, numero)).toISOString().slice(0, 10);
  };

  const coord = () => ({ usuario: s.coordinacion, clave: clave() });
  const agendar = (datos: Fila = {}) => s.e.llamar('post', 'agenda/citas', s.cita({ fecha: dia, ...datos }), coord());
  const cancelar = (cita: Fila) =>
    s.e.ok('post', `agenda/citas/${cita.id_cita}/cancelar`, { version: 1, motivo: 'ERROR_AGENDA' }, coord());
  const deshacer = (hecho: Fila) =>
    s.e.llamar('post', `agenda/operaciones/${hecho.operacion.id}/deshacer`, undefined, coord());
  const parte = () =>
    s.e.llamar(
      'post',
      'contabilidad/venta-clase/registrar',
      {
        ...{ fecha_transaccion: dia, id_estudiante: s.alumnos[0], id_tutor: s.tutorAna, id_aula: s.aula },
        ...{ id_materia_tree: s.materia, motivo_clase: 'APOYO', hora_ingreso: '15:00', hora_salida: '16:30' },
        monto_efectivo: 105,
      },
      { usuario: s.contador, clave: clave() },
    );
  const deLaClase = () => ({
    ...{ id_aula: s.aula, id_estudiante: s.alumnos[0], id_tutor: s.tutorAna, id_materia_tree: s.materia },
    ...{
      motivo: 'APOYO',
      hora_llegada: `${dia}T15:00:00`,
      hora_salida: `${dia}T16:30:00`,
      estado_operativo: 'CERRADA',
    },
  });
  const CLASE = 'servicios_educativos/clase-por-hora';
  const porHora = () => s.e.llamar('post', CLASE, deLaClase(), { usuario: s.coordinacion });
  const curso = async () =>
    s.e.llamar(
      'post',
      'servicios_educativos/clase-curso',
      {
        ...{ id_curso_version: await crearCurso(s.e), id_tutor: s.tutorAna, id_aula: s.aula, fecha: dia },
        ...{ hora_inicio_real: '15:00', hora_fin_real: '16:30' },
      },
      { usuario: s.administracion },
    );
  const estado = ({ status, body }: { status: number; body: Fila }) => [status, body.error?.code];
  /** Clases del tutor que hoy se le pagarían o que lo tienen ocupado a esa hora. */
  const vivas = async () => {
    const [{ clases, ventas, ocupado }] = await s.e.sql(
      `SELECT (SELECT count(*)::int FROM servicios_educativos.clase_por_hora
                WHERE hora_llegada::date = $1 AND estado_operativo <> 'ANULADA') AS clases,
              (SELECT count(*)::int FROM contabilidad.transaccion_venta
                WHERE fecha_venta = $1 AND estado_documento = 'CONTABILIZADO') AS ventas,
              (SELECT count(*)::int FROM servicios_educativos.agenda_ocupacion
                WHERE lower(periodo)::date = $1 AND tipo = 'TUTOR') AS ocupado`,
      [dia],
    );
    return { clases, ventas, ocupado };
  };

  it('cancelada, cobrada por el parte: no se deshace la cancelación, ni entra otra cita, curso o clase', async () => {
    const hecho = await cancelar(await s.crear({ fecha: dia }));
    expect((await parte()).status).toBe(201);
    expect(estado(await deshacer(hecho))).toEqual([409, 'NO_SE_PUEDE_DESHACER']);
    expect(estado(await agendar())).toEqual([409, 'CHOQUE_DE_AGENDA']);
    expect(estado(await curso())).toEqual([409, 'CHOQUE_DE_AGENDA']);
    expect((await porHora()).status).toBe(409);
    expect(await vivas()).toEqual({ clases: 1, ventas: 1, ocupado: 0 });
  });

  it('movida, y otra clase en el hueco: no se deshace el movimiento', async () => {
    const cita = await s.crear({ fecha: dia });
    const cambios = { hora_inicio: '18:00', hora_fin: '19:30' };
    const hecho = await s.e.ok('patch', `agenda/citas/${cita.id_cita}`, { version: 1, cambios }, coord());
    expect((await porHora()).status).toBe(201);
    expect(estado(await deshacer(hecho))).toEqual([409, 'NO_SE_PUEDE_DESHACER']);
    expect(await vivas()).toEqual({ clases: 1, ventas: 0, ocupado: 1 });
  });

  it('una clase anulada no se reactiva sobre la cita que tomó su hora; al cancelarla, sí', async () => {
    const { id_clase } = (await porHora()).body.data;
    const editar = (datos: Fila) => s.e.llamar('patch', `${CLASE}/${id_clase}`, datos, { usuario: s.coordinacion });
    expect((await editar({ estado_operativo: 'ANULADA' })).status).toBe(200);
    const cita = await s.crear({ fecha: dia });
    expect(estado(await editar({ estado_operativo: 'CERRADA' }))).toEqual([409, 'CLASE_DE_LA_AGENDA']);
    await cancelar(cita);
    expect((await editar({ estado_operativo: 'CERRADA' })).status).toBe(200);
  });

  it('la importación cumple las mismas reglas y no guarda nada si una fila choca', async () => {
    await s.crear({ fecha: dia });
    const libre = { ...deLaClase(), hora_llegada: `${dia}T10:00:00`, hora_salida: `${dia}T11:00:00` };
    const importar = (...items: Fila[]) =>
      s.e.llamar('post', `${CLASE}/batch/process`, { mode: 'create', items }, { usuario: s.coordinacion });
    expect(estado(await importar(libre, deLaClase()))).toEqual([409, 'CLASE_DE_LA_AGENDA']);
    expect(await vivas()).toEqual({ clases: 0, ventas: 0, ocupado: 1 });
    expect((await importar(libre)).status).toBe(201);
  });

  it('a la vez: deshacer, dos partes, la ruta antigua, un curso y otra cita dejan una sola clase', async () => {
    for (let i = 0; i < 8; i += 1) {
      siguienteDia();
      await s.reloj(`${dia}T08:00:00`);
      const hecho = await cancelar(await s.crear({ fecha: dia }));
      const respuestas = await Promise.all([deshacer(hecho), parte(), parte(), porHora(), curso(), agendar()]);
      expect(respuestas.filter(({ status }) => ![200, 201, 409].includes(status))).toEqual([]);
      const { clases, ventas, ocupado } = await vivas();
      expect(clases + ocupado).toBe(1);
      expect(ventas).toBeLessThanOrEqual(clases);
    }
  });

  it('el permiso de la agenda no queda puesto en ninguna conexión, tampoco si algo falla a medias', async () => {
    const cita = await s.crear({ fecha: dia });
    await s.reloj(`${dia}T15:00:00`);
    const iniciar = { usuario: s.ana, clave: clave() };
    await s.e.ok('post', `tutor/citas/${cita.id_cita}/iniciar`, { version: 1 }, iniciar);
    await s.reloj(`${dia}T16:30:00`);
    // Falla después de escribir la clase: la declaración no se puede guardar.
    await s.e.sql(
      `ALTER TABLE servicios_educativos.cita_cierre ADD CONSTRAINT ck_prueba CHECK (enviado IS NULL) NOT VALID`,
    );
    const cerrar = () =>
      s.e.llamar(
        'post',
        `tutor/citas/${cita.id_cita}/cerrar`,
        { version: 2, alumnos: [pago(s.alumnos[0])] },
        { usuario: s.ana, clave: clave() },
      );
    const fallidos = await Promise.all(Array.from({ length: 12 }, cerrar));
    expect(fallidos.every(({ status }) => status >= 400)).toBe(true);
    await s.e.sql(`ALTER TABLE servicios_educativos.cita_cierre DROP CONSTRAINT ck_prueba`);
    expect((await cerrar()).status).toBe(200);

    const { master } = s.e.db.driver as unknown as { master: import('pg').Pool };
    const conexiones = await Promise.all(Array.from({ length: master.options.max ?? 10 }, () => master.connect()));
    const valores = await Promise.all(
      conexiones.map((c) => c.query(`SELECT COALESCE(current_setting('cpa.agenda_motor', true), '') AS motor`)),
    );
    conexiones.forEach((c) => c.release());
    expect(new Set(valores.map(({ rows }) => rows[0].motor))).toEqual(new Set(['']));
    // Ni lo activa quien escribe un campo con ese nombre.
    const { status } = await s.e.llamar(
      'post',
      CLASE,
      { ...deLaClase(), 'cpa.agenda_motor': 'si' },
      { usuario: s.coordinacion },
    );
    expect(status).toBeGreaterThanOrEqual(400);
  });
});
