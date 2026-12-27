import { Fila } from '../etapa1/entorno';
import { comoContador, clave, crearEscenario, Escenario, LUNES, pago } from './agenda';

jest.setTimeout(120000);

describe('Lo que encontró la revisión', () => {
  let s: Escenario;
  beforeAll(async () => {
    s = await crearEscenario('revision');
  });
  afterAll(() => s?.e.cerrar());
  beforeEach(async () => {
    await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion,
      servicios_educativos.bloqueo_agenda CASCADE`);
    await s.e.sql(`DELETE FROM servicios_educativos.clase_por_hora`);
    await s.e.sql(`DELETE FROM servicios_educativos.tarifa_clase WHERE id_materia_tree IS NOT NULL`);
    await s.reloj(`${LUNES}T08:00:00`);
  });

  const lugar = { motivo_en_lugar: 'El tutor no tiene señal' };
  const comoTutor = (ruta: string, cuerpo?: unknown) =>
    s.e.llamar('post', `tutor/citas/${ruta}`, cuerpo, { usuario: s.ana, clave: clave() });
  const comoCoord = (ruta: string, cuerpo?: unknown) =>
    s.e.llamar('post', `agenda/citas/${ruta}`, cuerpo, { usuario: s.coordinacion, clave: clave() });
  const cambiar = (puerta: 'agenda' | 'tutor', cita: Fila, alcance: string, cambios: Fila) =>
    s.e.llamar(
      'patch',
      `${puerta}/citas/${cita.id_cita}`,
      { version: cita.version, alcance, cambios },
      { usuario: puerta === 'tutor' ? s.ana : s.coordinacion },
    );
  /** Lunes 1, 8, 15 y 22 de marzo. */
  const serie = async (): Promise<Fila[]> =>
    (
      await s.e.ok('post', 'agenda/citas', s.cita({ repeticion: { dias: [1], hasta: '2027-03-22' } }), {
        usuario: s.coordinacion,
      })
    ).citas;
  const todas = async (): Promise<Fila[]> =>
    (await s.e.ok('get', 'agenda/agenda?desde=2027-02-22&hasta=2027-04-20', undefined, { usuario: s.coordinacion }))
      .citas;

  describe('aislamiento del tutor', () => {
    it('una serie compartida: el tutor solo cambia, cancela y cuenta sus propias clases', async () => {
      const citas = await serie();
      await cambiar('agenda', citas[2], 'ESTA', { id_tutor: s.tutorBeto });
      const { body, status } = await cambiar('tutor', citas[0], 'TODAS', { motivo: 'EXAMEN' });
      expect(status).toBe(200);
      expect(body.data.retiradas).toEqual([]);
      expect(body.data.citas[0].serie).toMatchObject({ programadas_total: 3, programadas_desde_esta: 3 });
      expect((await todas()).map((c) => c.motivo)).toEqual(['EXAMEN', 'EXAMEN', 'APOYO', 'EXAMEN']);
      await comoTutor(`${citas[0].id_cita}/cancelar`, { version: 2, alcance: 'TODAS', motivo: 'ERROR_AGENDA' });
      expect((await todas()).map((c) => c.estado)).toEqual(['CANCELADA', 'CANCELADA', 'PROGRAMADA', 'CANCELADA']);
    });

    it('revisar no dice el nombre, el horario ni la tarifa de un alumno ajeno', async () => {
      const [ajeno] = await s.e.sql(
        `INSERT INTO persona.persona (nombres, apellidos) VALUES ('Reservada', 'Ajena') RETURNING id_persona`,
      );
      await s.e.sql(
        `INSERT INTO persona.persona_estudiante (id_persona, tipo, carrera, anio_ingreso) VALUES ($1, 'UNIVERSITARIO', 'Derecho', 2025)`,
        [ajeno.id_persona],
      );
      await s.crear({ id_tutor: s.tutorBeto, id_aula: s.aula2, alumnos: [ajeno.id_persona] });
      const { id_tutor: _, ...mia } = s.cita({ alumnos: [ajeno.id_persona] });
      const { status, body } = await comoTutor('revisar', mia);
      expect([status, body.error?.code]).toEqual([422, 'REFERENCIA_INEXISTENTE']);
      expect(JSON.stringify(body)).not.toContain('Reservada');
    });

    it('el historial empieza cuando la clase pasa a ser suya, y no ve por qué se bloqueó un aula', async () => {
      const cita = await s.crear({ id_tutor: s.tutorBeto, alumnos: [s.alumnos[0], s.alumnos[3]] });
      await cambiar('agenda', cita, 'ESTA', { id_tutor: s.tutorAna, alumnos: [s.alumnos[0]] });
      const historial = (await s.e.ok('get', `tutor/citas/${cita.id_cita}/historial`, undefined, {
        usuario: s.ana,
      })) as unknown as Fila[];
      expect(historial.map((v) => v.datos.id_tutor)).toEqual([s.tutorAna]);
      const bloqueo = { tipo: 'AULA', id_recurso: s.aula2, desde: `${LUNES}T10:00`, hasta: `${LUNES}T11:00` };
      await s.e.ok(
        'post',
        'agenda/bloqueos',
        { ...bloqueo, motivo: 'Entrevista con Rosa' },
        { usuario: s.coordinacion },
      );
      const suyo = await s.e.ok('get', `tutor/agenda?desde=${LUNES}&hasta=${LUNES}`, undefined, { usuario: s.ana });
      expect(suyo.bloqueos).toHaveLength(1);
      expect(JSON.stringify(suyo.bloqueos)).not.toContain('Rosa');
    });
  });

  describe('dinero', () => {
    it('iniciar y cerrar con todos en falta paga lo mismo que «nadie vino»', async () => {
      const cita = await s.crear();
      await s.reloj(`${LUNES}T15:00:00`);
      await comoTutor(`${cita.id_cita}/iniciar`, { version: 1 });
      const cerrar = () =>
        comoTutor(`${cita.id_cita}/cerrar`, {
          version: 2,
          alumnos: [{ id: s.alumnos[0], falta: true, debe: '52.50' }],
        });
      await s.reloj(`${LUNES}T15:14:59`);
      expect((await cerrar()).body.error?.code).toBe('AUN_NO_SE_PUEDE_MARCAR');
      await s.reloj(`${LUNES}T16:30:00`);
      const { body } = await cerrar();
      expect(body.error).toBeUndefined();
      expect(body.data).toMatchObject({
        estado: 'NO_ASISTIO',
        numero_clase: expect.stringMatching(/^CL-2027-/),
        pago_tutor_cargo: '33.75',
        alumnos: [{ falta: true, cargo: '52.50' }],
      });
      // Sin minutos reales por pagar: el tutor cobra su 50 %, no además la hora completa.
      expect(
        await s.e.sql(`SELECT id_clase, concepto, importe::text FROM contabilidad.v_pendientes_pago_tutor`),
      ).toEqual([{ id_clase: null, concepto: 'FALTA', importe: '33.75' }]);
      expect(
        await s.e.sql(`SELECT 1 FROM servicios_educativos.clase_por_hora WHERE estado_operativo = 'ABIERTA'`),
      ).toEqual([]);
    });

    it('dos tarifas de la misma materia desde el mismo día: gana la general, se elija el tema que se elija', async () => {
      const [general] = await s.e.sql(`SELECT nombre FROM servicios_educativos.materia_tree WHERE id_tree = $1`, [
        s.materia,
      ]);
      const [tema] = await s.e.sql(
        `INSERT INTO servicios_educativos.materia_tree (nombre, tema, subtema) VALUES ($1, 'Tema de prueba', 'Uno') RETURNING id_tree`,
        [general.nombre],
      );
      const tarifa = (materia: string, precio: number) =>
        s.e.sql(
          `INSERT INTO servicios_educativos.tarifa_clase (id_materia_tree, precio_hora, vigente_desde) VALUES ($1, $2, '2025-01-01')`,
          [materia, precio],
        );
      await tarifa(s.materia, 80);
      await tarifa(tema.id_tree, 90);
      const precio = async (materia: string, hora: string) =>
        (await s.crear({ id_materia: materia, hora_inicio: `${hora}:00`, hora_fin: `${Number(hora) + 1}:00` }))
          .precio_alumno;
      expect([await precio(s.materia, '10'), await precio(tema.id_tree, '12')]).toEqual(['80.00', '80.00']);
    });

    it('estirar toda la serie respeta la hora propia de cada excepción', async () => {
      const citas = await serie();
      await cambiar('agenda', citas[2], 'ESTA', { hora_inicio: '13:00', hora_fin: '14:30' });
      const { status } = await cambiar('agenda', citas[0], 'TODAS', { hora_fin: '17:00' });
      expect(status).toBe(200);
      expect((await todas()).map((c) => [c.hora_inicio, c.hora_fin, c.precio_alumno])).toEqual([
        ['15:00', '17:00', '140.00'],
        ['15:00', '17:00', '140.00'],
        ['13:00', '15:00', '140.00'],
        ['15:00', '17:00', '140.00'],
      ]);
    });

    it('no nace un cargo por cancelar en un periodo cerrado', async () => {
      const cita = await s.crear({ fecha: '2027-05-03' });
      await s.reloj('2027-06-01T09:00:00');
      await s.e.sql(
        `INSERT INTO contabilidad.periodo_contable (codigo, anio, mes, fecha_inicio, fecha_fin, estado, fecha_cierre, id_usuario_cierre)
         VALUES ('2027-05', 2027, 5, '2027-05-01', '2027-05-31', 'CERRADO', now(), $1)`,
        [s.contador],
      );
      const cancelar = (motivo: string) => comoCoord(`${cita.id_cita}/cancelar`, { version: 1, motivo });
      expect((await cancelar('AVISO_ALUMNO')).body.error?.code).toBe('PERIODO_CERRADO');
      expect((await cancelar('ERROR_AGENDA')).status).toBe(200);
    });
  });

  describe('clases de otro día', () => {
    it('el tutor no edita, mueve ni cancela una clase que ya pasó; coordinación sí', async () => {
      const cita = await s.crear({ alumnos: [s.alumnos[0], s.alumnos[1]] });
      await s.reloj('2027-03-02T09:00:00');
      const propia = await s.e.ok('get', `tutor/citas/${cita.id_cita}`, undefined, { usuario: s.ana });
      expect(propia.acciones).toEqual([]);
      const intentos = [
        await cambiar('tutor', cita, 'ESTA', { alumnos: [s.alumnos[0]] }),
        await cambiar('tutor', cita, 'ESTA', { fecha: '2027-03-09' }),
        await comoTutor(`${cita.id_cita}/cancelar`, { version: 1, motivo: 'ERROR_AGENDA' }),
      ];
      expect(intentos.map(({ body }) => body.error?.code)).toEqual(['FECHA_PASADA', 'FECHA_PASADA', 'FECHA_PASADA']);
      expect((await cambiar('agenda', cita, 'ESTA', { alumnos: [s.alumnos[0]] })).status).toBe(200);
    });

    it('la marca de atraso conserva el primer motivo, por la API y por SQL', async () => {
      const cita = await s.crear();
      await s.reloj('2027-03-03T09:00:00');
      const mover = (version: number, fecha: string, motivo_atraso: string) =>
        s.e.ok(
          'patch',
          `agenda/citas/${cita.id_cita}`,
          { version, cambios: { fecha, motivo_atraso } },
          {
            usuario: s.coordinacion,
          },
        );
      await mover(1, '2027-03-02', 'El primero');
      const { citas } = await mover(2, '2027-02-26', 'El segundo');
      expect(citas[0].atraso).toMatchObject({ motivo: 'El primero' });
      for (const cambio of [`atraso_motivo = 'Otro'`, `atraso_por = 1`, `atraso_registrado = now()`]) {
        await expect(
          s.e.sql(`UPDATE servicios_educativos.cita SET ${cambio} WHERE id_cita = $1`, [cita.id_cita]),
        ).rejects.toThrow(/marca de atraso/);
      }
    });

    it('cambiar la fecha de llegada no evita decir por qué se cierra tarde', async () => {
      const [clase] = await s.e.sql(
        `INSERT INTO servicios_educativos.clase_por_hora (id_aula, id_estudiante, id_tutor, id_materia_tree, motivo, hora_llegada)
         VALUES ($1, $2, $3, $4, 'APOYO', '2027-02-26 15:00') RETURNING id_clase`,
        [s.aula, s.alumnos[0], s.tutorAna, s.materia],
      );
      const editar = (datos: Fila) =>
        s.e.llamar('patch', `servicios_educativos/clase-por-hora/${clase.id_clase}`, datos, {
          usuario: s.coordinacion,
        });
      const hoy = { hora_llegada: `${LUNES}T06:00:00`, hora_salida: `${LUNES}T07:00:00`, estado_operativo: 'CERRADA' };
      expect((await editar(hoy)).body.error?.field).toBe('atraso_motivo');
      // Ni cerrarla hoy y pasarla después a un día anterior.
      await s.e.sql(`DELETE FROM servicios_educativos.clase_por_hora`);
      const [otra] = await s.e.sql(
        `INSERT INTO servicios_educativos.clase_por_hora (id_aula, id_estudiante, id_tutor, id_materia_tree, motivo, hora_llegada, hora_salida, estado_operativo)
         VALUES ($1, $2, $3, $4, 'APOYO', '2027-03-01 06:00', '2027-03-01 07:00', 'CERRADA') RETURNING id_clase`,
        [s.aula, s.alumnos[0], s.tutorAna, s.materia],
      );
      const { body } = await s.e.llamar(
        'patch',
        `servicios_educativos/clase-por-hora/${otra.id_clase}`,
        { hora_llegada: '2027-02-20T06:00:00' },
        { usuario: s.coordinacion },
      );
      expect(body.error?.field).toBe('atraso_motivo');
    });
  });

  it('repetir sin que caiga ningún otro día deja la clase suelta', async () => {
    const cita = await s.crear();
    const repetir = (version: number, hasta: string) =>
      cambiar('agenda', { ...cita, version }, 'ESTA', { repeticion: { dias: [1], hasta } });
    expect((await repetir(1, '2027-03-05')).body.data.citas).toHaveLength(1);
    expect((await repetir(2, '2027-03-08')).status).toBe(200);
  });

  it('una clase observada se corrige a «nadie vino» sin dejar minutos por pagar', async () => {
    const cita = await s.crear();
    await s.reloj(`${LUNES}T15:00:00`);
    await comoTutor(`${cita.id_cita}/iniciar`, { version: 1 });
    await s.reloj(`${LUNES}T16:30:00`);
    await comoTutor(`${cita.id_cita}/cerrar`, { version: 2, alumnos: [pago(s.alumnos[0])] });
    await comoContador(s, cita.id_cita, 'observar', { motivo: 'No vino nadie' });
    const { body } = await comoTutor(`${cita.id_cita}/corregir`, {
      version: 4,
      alumnos: [{ id: s.alumnos[0], falta: true, debe: '52.50' }],
    });
    expect(body.data).toMatchObject({ estado: 'NO_ASISTIO', pago_tutor_cargo: '33.75' });
    expect(await s.e.sql(`SELECT id_clase, concepto, importe::text FROM contabilidad.v_pendientes_pago_tutor`)).toEqual(
      [{ id_clase: null, concepto: 'FALTA', importe: '33.75' }],
    );
  });
});
