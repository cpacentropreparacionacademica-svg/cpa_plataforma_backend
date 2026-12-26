import { crearEstudiante, crearPersona } from '../etapa1/datos';
import { Fila } from '../etapa1/entorno';
import { crearFichaTutor, crearUsuario } from '../etapa2/personas';
import { clave, crearEscenario, Escenario, pago } from './agenda';

jest.setTimeout(240000);

const GENERAL = 'servicios_educativos/pago-tutor-general';

describe('Pago por hora del tutor', () => {
  let s: Escenario;
  let admin: { usuario: number };
  /** Sin pago propio. */
  let tutor: string;
  beforeAll(async () => {
    s = await crearEscenario('pago_por_hora');
    admin = { usuario: s.administracion };
    tutor = String(await crearFichaTutor(s.e, await crearPersona(s.e, 'Sin pago propio')));
    await s.e.ok('patch', `personas/tutor/${tutor}`, { pago_por_hora: null }, admin);
  });
  afterAll(() => s?.e.cerrar());

  const ficha = async (id: string | number) => {
    const { pago_por_hora, pago_hora_aplicado, pago_hora_origen } = await s.e.ok(
      'get',
      `personas/tutor/${id}`,
      undefined,
      admin,
    );
    return [pago_por_hora, pago_hora_aplicado, pago_hora_origen];
  };
  const congelado = async (cita: Fila) =>
    (
      await s.e.sql(`SELECT tarifa_tutor_hora AS t FROM servicios_educativos.cita WHERE id_cita = $1`, [cita.id_cita])
    )[0].t;

  it('alta: vacío usa el general y cero es cero a propósito', async () => {
    const alta = async (datos: Fila) => {
      const id = await crearPersona(s.e);
      const especialidad = { nivel_experiencia: 'SENIOR', tipo_estudiante_especialidad: 'UNIVERSITARIO' };
      const cuerpo = { id_persona: id, tutor: { ...especialidad, ...datos } };
      return s.e.llamar('post', 'personas/tutor/registrar', cuerpo, admin);
    };
    for (const [datos, esperado] of [
      [{}, [null, '25.00', 'GENERAL']],
      [{ pago_por_hora: '' }, [null, '25.00', 'GENERAL']],
      [{ pago_por_hora: null }, [null, '25.00', 'GENERAL']],
      [{ pago_por_hora: 0 }, ['0.00', '0.00', 'PROPIO']],
      [{ pago_por_hora: 45 }, ['45.00', '45.00', 'PROPIO']],
    ] as Array<[Fila, unknown[]]>) {
      const { body } = await alta(datos);
      const { id_tutor, pago_hora_aplicado, pago_hora_origen } = body.data.tutor;
      expect([pago_hora_aplicado, pago_hora_origen]).toEqual(esperado.slice(1));
      expect(await ficha(id_tutor)).toEqual(esperado);
    }
    expect((await alta({ pago_por_hora: -1 })).body.error).toMatchObject({ field: 'pago_por_hora' });
  });

  it('edición: poner, quitar y no tocar; la respuesta y la lista dicen lo aplicado', async () => {
    const editar = (datos: Fila) => s.e.ok('patch', `personas/tutor/${tutor}`, datos, admin);
    expect(await editar({ pago_por_hora: 30 })).toMatchObject({
      pago_hora_aplicado: '30.00',
      pago_hora_origen: 'PROPIO',
    });
    await editar({ nivel_experiencia: 'RECLUTA', pago_hora_aplicado: '99.00' });
    expect(await ficha(tutor)).toEqual(['30.00', '30.00', 'PROPIO']);
    expect(await editar({ pago_por_hora: null, telefono: '70000000' })).toMatchObject({
      ...{ telefono: '70000000', pago_hora_aplicado: '25.00', pago_hora_origen: 'GENERAL' },
    });
    await editar({ pago_por_hora: 0 });
    expect(await ficha(tutor)).toEqual(['0.00', '0.00', 'PROPIO']);
    await editar({ pago_por_hora: '' });
    expect(await ficha(tutor)).toEqual([null, '25.00', 'GENERAL']);
    const lista = await s.e.ok('get', 'personas/tutor?limit=100', undefined, admin);
    expect(lista.find((t: Fila) => String(t.id_tutor) === tutor)).toMatchObject({ pago_hora_origen: 'GENERAL' });
    const [{ n }] = await s.e.sql(
      `SELECT COUNT(*)::int AS n FROM seguridad.auditoria WHERE tabla = 'persona.persona_tutor' AND id_usuario = $1`,
      [s.administracion],
    );
    expect(n).toBeGreaterThan(0);
  });

  it('quien edita fichas pero no fija tarifas no cambia el pago; reenviarlo igual sí se acepta', async () => {
    const academico = { usuario: await crearUsuario(s.e, ['DIRECTOR_ACADEMICO']) };
    const editar = (datos: Fila) => s.e.llamar('patch', `personas/tutor/${s.tutorBeto}`, datos, academico);
    for (const pago_por_hora of [90, null, '', 0]) {
      const { status, body } = await editar({ pago_por_hora });
      expect([status, body.error?.field]).toEqual([403, 'pago_por_hora']);
    }
    expect((await editar({ pago_por_hora: '45.00', nivel_experiencia: 'SENIOR' })).status).toBe(200);
    const varios = { items: [{ id_tutor: s.tutorBeto, pago_por_hora: 90 }] };
    expect((await s.e.llamar('patch', 'personas/tutor/batch', varios, academico)).status).toBe(403);
    expect(await ficha(s.tutorBeto)).toEqual(['45.00', '45.00', 'PROPIO']);
  });

  it('el tutor ve el suyo en su configuración; coordinación, ninguno', async () => {
    const leer = async (ruta: string, usuario: number) => (await s.e.ok('get', ruta, undefined, { usuario })).pago_hora;
    expect(await leer('tutor/configuracion', s.ana)).toEqual({ monto: '45.00', origen: 'PROPIO' });
    expect(await leer('agenda/configuracion', s.coordinacion)).toBeNull();
    expect((await s.e.llamar('get', GENERAL, undefined, { usuario: s.ana })).status).toBe(403);
  });

  it('un cambio con fecha futura: cada clase lleva el de su día y nada de lo guardado cambia', async () => {
    const serie = await s.e.ok(
      'post',
      'agenda/citas',
      s.cita({ id_tutor: tutor, repeticion: { dias: [1], hasta: '2027-03-15' } }),
      { usuario: s.coordinacion },
    );
    const nuevo = await s.e.ok('post', GENERAL, { pago_hora: 32, vigente_desde: '2027-03-08' }, admin);
    const [primera] = serie.citas;
    expect(await congelado(primera)).toBe('25.00');
    for (const cita of serie.citas) expect(await congelado(cita)).toBe('25.00');

    const despues = await s.e.ok(
      'post',
      'agenda/citas',
      s.cita({
        id_tutor: tutor,
        hora_inicio: '10:00',
        hora_fin: '11:00',
        repeticion: { dias: [1], hasta: '2027-03-15' },
      }),
      { usuario: s.coordinacion },
    );
    expect(await Promise.all(despues.citas.map(congelado))).toEqual(['25.00', '32.00', '32.00']);

    // Cambiar la hora conserva el pago; pasarla a otro día o a otro tutor toma el que toca.
    const mover = async (cita: Fila, datos: Fila) => {
      const { version } = await s.e.ok('get', `agenda/citas/${cita.id_cita}`, undefined, { usuario: s.coordinacion });
      await s.e.ok('patch', `agenda/citas/${cita.id_cita}`, { version, alcance: 'ESTA', cambios: datos }, { usuario: s.coordinacion }); // prettier-ignore
      return congelado(cita);
    };
    await s.e.ok('patch', `${GENERAL}/${nuevo.id_pago_tutor_general}`, { pago_hora: 33 }, admin);
    expect(await mover(despues.citas[1], { hora_inicio: '11:00', hora_fin: '12:00' })).toBe('32.00');
    expect(await mover(despues.citas[0], { fecha: '2027-03-09' })).toBe('33.00');
    expect(await mover(despues.citas[2], { id_tutor: s.tutorBeto })).toBe('45.00');
  });

  it('una clase atrasada usa el pago y la tarifa de su día, y la vista de pago dice lo mismo', async () => {
    await s.e.ok('post', GENERAL, { pago_hora: 20, vigente_desde: '2026-10-01', vigente_hasta: '2026-10-31' }, admin);
    const crear = async (fecha: string) => {
      const cita = await s.crear({ id_tutor: tutor, fecha, motivo_atraso: 'Se anotó en papel' });
      const cuerpo = {
        ...{ version: cita.version, motivo_en_lugar: 'Se anotó en papel', alumnos: [pago(s.alumnos[0])] },
        ...{ hora_inicio_real: `${fecha}T15:00:00`, hora_fin_real: `${fecha}T16:30:00` },
      };
      await s.e.ok('post', `agenda/citas/${cita.id_cita}/registrar-dictada`, cuerpo, {
        usuario: s.coordinacion,
        clave: clave(),
      });
      return congelado(cita);
    };
    expect([await crear('2026-10-05'), await crear('2026-11-02')]).toEqual(['20.00', '25.00']);
    const vista = () =>
      s.e.sql(
        `SELECT tarifa_hora_actual AS t FROM contabilidad.v_pendientes_pago_tutor WHERE id_tutor = $1 ORDER BY hora_llegada`,
        [tutor],
      );
    // Una sin cita, del mismo mes que la primera.
    await s.e.sql(
      `INSERT INTO servicios_educativos.clase_por_hora (id_aula, id_estudiante, id_tutor, id_materia_tree, motivo, hora_llegada, hora_salida, estado_operativo)
       VALUES ($1, $2, $3, $4, 'APOYO', '2026-10-06 09:00', '2026-10-06 10:00', 'CERRADA')`,
      [s.aula, await crearEstudiante(s.e), tutor, s.materia],
    );
    expect((await vista()).map(({ t }) => t)).toEqual(['20.00', '20.00', '25.00']);
    await s.e.ok('patch', `personas/tutor/${tutor}`, { pago_por_hora: 60 }, admin);
    expect((await vista()).map(({ t }) => t)).toEqual(['20.00', '60.00', '25.00']);
    await s.e.ok('patch', `personas/tutor/${tutor}`, { pago_por_hora: null }, admin);
  });

  it('el primero no se mueve, termina ni da de baja, su monto sí; dos con el mismo inicio, no', async () => {
    const [{ id }] = await s.e.sql(
      `SELECT id_pago_tutor_general AS id FROM servicios_educativos.pago_tutor_general WHERE vigente_desde = '2000-01-01'`,
    );
    const editar = (datos: Fila) => s.e.llamar('patch', `${GENERAL}/${id}`, datos, admin);
    for (const datos of [
      { vigente_desde: '2027-01-01' },
      { vigente_hasta: '2028-01-01' },
      { estado_registro: 'Inactivo' },
    ]) {
      const { status, body } = await editar(datos);
      expect([status, body.error.code]).toEqual([422, 'REGLA_NO_CUMPLIDA']);
    }
    expect((await editar({ pago_hora: 26 })).status).toBe(200);
    expect(await ficha(tutor)).toEqual([null, '26.00', 'GENERAL']);
    await editar({ pago_hora: 25 });
    const repetido = await s.e.llamar('post', GENERAL, { pago_hora: 1, vigente_desde: '2000-01-01' }, admin);
    expect([repetido.status, repetido.body.error.code]).toEqual([409, 'DUPLICADO']);
    expect((await s.e.llamar('post', GENERAL, { pago_hora: -1, vigente_desde: '2027-01-01' }, admin)).body.error.field).toBe('pago_hora'); // prettier-ignore
    const [{ n }] = await s.e.sql(
      `SELECT COUNT(*)::int AS n FROM seguridad.auditoria WHERE tabla = 'servicios_educativos.pago_tutor_general' AND id_usuario = $1`,
      [s.administracion],
    );
    expect(n).toBeGreaterThan(0);
  });
});
