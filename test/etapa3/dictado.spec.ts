import { Fila } from '../etapa1/entorno';
import { clave, crearEscenario, Escenario, LUNES, pago } from './agenda';

jest.setTimeout(120000);

describe('Iniciar, cerrar y registrar', () => {
  let s: Escenario;
  beforeAll(async () => {
    s = await crearEscenario('dictado');
  });
  afterAll(() => s?.e.cerrar());
  beforeEach(async () => {
    await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion,
      infraestructura.correlativo_documento CASCADE`);
    await s.e.sql(`DELETE FROM servicios_educativos.clase_por_hora`);
    await s.reloj(`${LUNES}T08:00:00`);
  });

  const comoTutor = (ruta: string, cuerpo?: unknown, usuario = s.ana, opciones: Fila = {}) =>
    s.e.llamar('post', `tutor/citas/${ruta}`, cuerpo, { usuario, clave: clave(), ...opciones });
  const comoCoord = (ruta: string, cuerpo?: unknown) =>
    s.e.llamar('post', `agenda/citas/${ruta}`, cuerpo, { usuario: s.coordinacion, clave: clave() });
  const nocturna = () => s.crear({ hora_inicio: '20:00', hora_fin: '21:30' });
  const lugar = { motivo_en_lugar: 'El tutor no tiene señal' };
  const claseDe = async (cita: Fila) =>
    (
      await s.e.sql(
        `SELECT cph.*, to_char(hora_llegada, 'HH24:MI:SS') AS llegada, to_char(hora_salida, 'HH24:MI:SS') AS salida
           FROM servicios_educativos.clase_por_hora cph JOIN servicios_educativos.cita USING (id_clase) WHERE id_cita = $1`,
        [cita.id_cita],
      )
    )[0];

  it.each([
    ['19:44:59', 409, 'AUN_NO_SE_PUEDE_INICIAR'],
    ['19:45:00', 200, null],
    ['19:59:00', 200, null],
    ['20:01:00', 200, null],
    ['21:29:59', 200, null],
    ['21:30:00', 409, 'FECHA_PASADA'],
  ])('a las %s iniciar responde %i', async (hora, status, codigo) => {
    const cita = await nocturna();
    await s.reloj(`${LUNES}T${hora}`);
    const respuesta = await comoTutor(`${cita.id_cita}/iniciar`, { version: 1 });
    expect([respuesta.status, respuesta.body.error?.code ?? null]).toEqual([status, codigo]);
    if (status === 200) {
      expect(respuesta.body.data).toMatchObject({
        estado: 'EN_CURSO',
        numero_clase: 'CL-2027-0001',
        hora_inicio_real: `${LUNES}T${hora}`,
        hora_fin_real: null,
        inicio_por: null,
        acciones: ['CERRAR'],
      });
    }
  });

  it('solo inicia el tutor asignado; coordinación, con motivo y dejando su nombre', async () => {
    const cita = await s.crear();
    await s.reloj(`${LUNES}T15:00:00`);
    expect((await comoTutor(`${cita.id_cita}/iniciar`, { version: 1 }, s.beto)).status).toBe(404);
    const sinMotivo = await comoCoord(`${cita.id_cita}/iniciar`, { version: 1 });
    expect([sinMotivo.status, sinMotivo.body.error]).toMatchObject([
      400,
      { code: 'DATO_OBLIGATORIO', field: 'motivo_en_lugar' },
    ]);
    for (const usuario of [s.administracion, s.contador]) {
      const ajeno = await s.e.llamar(
        'post',
        `agenda/citas/${cita.id_cita}/iniciar`,
        { version: 1, ...lugar },
        { usuario, clave: clave() },
      );
      expect(ajeno.status).toBe(403);
    }
    const { body } = await comoCoord(`${cita.id_cita}/iniciar`, { version: 1, ...lugar });
    expect(body.data.inicio_por).toEqual({ nombre: 'COORDINADOR_ACADEMICO Prueba', motivo: 'El tutor no tiene señal' });
  });

  it('exige la clave de idempotencia y repetir el envío devuelve la misma hora', async () => {
    const cita = await s.crear();
    await s.reloj(`${LUNES}T15:00:00`);
    const sin = await comoTutor(`${cita.id_cita}/iniciar`, { version: 1 }, s.ana, { clave: undefined });
    expect([sin.status, sin.body.error.field]).toEqual([400, 'Idempotency-Key']);
    const fija = clave();
    const una = await comoTutor(`${cita.id_cita}/iniciar`, { version: 1 }, s.ana, { clave: fija });
    await s.reloj(`${LUNES}T15:20:00`);
    const dos = await comoTutor(`${cita.id_cita}/iniciar`, { version: 1 }, s.ana, { clave: fija });
    expect(dos.body.data).toEqual(una.body.data);
  });

  it('no inicia una segunda clase con otra en curso', async () => {
    const [una, dos] = [await s.crear(), await s.crear({ hora_inicio: '16:30', hora_fin: '17:30' })];
    await s.reloj(`${LUNES}T16:20:00`);
    expect((await comoTutor(`${una.id_cita}/iniciar`, { version: 1 })).status).toBe(200);
    expect((await comoTutor(`${dos.id_cita}/iniciar`, { version: 1 })).body.error.code).toBe('OTRA_CLASE_EN_CURSO');
  });

  it('cierra con la hora en que se abrió el cierre aunque se envíe después; el alumno paga lo programado', async () => {
    const cita = await s.crear({ alumnos: [s.alumnos[0], s.alumnos[1]] });
    await s.reloj(`${LUNES}T15:04:10`);
    await comoTutor(`${cita.id_cita}/iniciar`, { version: 1 });
    await s.reloj(`${LUNES}T16:41:30`);
    const abierto = (await comoTutor(`${cita.id_cita}/cierre`)).body.data;
    expect(abierto).toMatchObject({
      version: 2,
      hora_fin_real: `${LUNES}T16:41:30`,
      hora_inicio_real: `${LUNES}T15:04:10`,
    });
    expect(abierto.alumnos[0]).toMatchObject({ precio: '105.00', falta: false, efectivo: '0.00', minutos_paquete: 0 });

    const alumnos = [pago(s.alumnos[0]), { id: s.alumnos[1], falta: true, debe: '52.50' }];
    await s.e.ok(
      'put',
      `tutor/citas/${cita.id_cita}/cierre`,
      { id_cierre: abierto.id_cierre, alumnos },
      { usuario: s.ana },
    );
    const otroAparato = (await comoTutor(`${cita.id_cita}/cierre`)).body.data;
    expect(otroAparato.alumnos[1]).toMatchObject({ falta: true, debe: '52.50' });

    await s.reloj(`${LUNES}T19:00:00`);
    const { status, body } = await comoTutor(`${cita.id_cita}/cerrar`, {
      version: 2,
      id_cierre: abierto.id_cierre,
      alumnos,
    });
    expect(status).toBe(200);
    expect(body.data).toMatchObject({
      estado: 'POR_CONFIRMAR',
      hora_fin_real: `${LUNES}T16:41:30`,
      fin_sin_confirmar: false,
      cierre_por: null,
    });
    expect(body.data.alumnos.map((a: Fila) => [a.precio, a.falta, a.cargo])).toEqual([
      ['105.00', false, null],
      ['105.00', true, '52.50'],
    ]);
    // Una sola clase para el grupo: el tutor cobra sus minutos una vez.
    expect(await claseDe(cita)).toMatchObject({ estado_operativo: 'CERRADA', llegada: '15:04:10', salida: '16:41:30' });
    const pendientes = await s.e.sql(`SELECT * FROM contabilidad.v_pendientes_pago_tutor WHERE id_tutor = $1`, [
      s.tutorAna,
    ]);
    expect(pendientes).toHaveLength(1);
    const [enviado] = await s.e.sql(`SELECT enviado FROM servicios_educativos.cita_cierre WHERE enviado IS NOT NULL`);
    expect(enviado.enviado[0]).toMatchObject({ id: s.alumnos[0], efectivo: '105.00' });
    expect((await comoTutor(`${cita.id_cita}/cerrar`, { version: 3, alumnos })).body.error.code).toBe(
      'TRANSICION_NO_PERMITIDA',
    );
  });

  it('sin señal acepta la hora del celular, marcada, y nunca una del futuro o anterior al inicio', async () => {
    const cita = await s.crear();
    await s.reloj(`${LUNES}T15:00:00`);
    await comoTutor(`${cita.id_cita}/iniciar`, { version: 1 });
    await s.reloj(`${LUNES}T18:00:00`);
    const enviar = (hora: string) =>
      comoTutor(`${cita.id_cita}/cerrar`, {
        version: 2,
        id_cierre: null,
        hora_fin_dispositivo: hora,
        alumnos: [pago(s.alumnos[0])],
      });
    for (const mala of ['2027-03-01T18:00:01', '2027-03-01T14:00:00', '2027-02-28T16:00:00']) {
      expect((await enviar(mala)).body.error.code).toBe('HORA_REAL_INVALIDA');
    }
    expect((await enviar('2027-03-01T16:32:00')).body.data).toMatchObject({
      fin_sin_confirmar: true,
      hora_fin_real: `${LUNES}T16:32:00`,
    });
  });

  it('al día siguiente el tutor no la cierra: coordinación, con la hora real, y queda ATRASADA', async () => {
    const cita = await nocturna();
    await s.reloj(`${LUNES}T20:00:00`);
    await comoTutor(`${cita.id_cita}/iniciar`, { version: 1 });
    await s.reloj('2027-03-02T01:00:01'); // Cinco horas después de empezar.
    const alumnos = [pago(s.alumnos[0])];
    expect((await comoTutor(`${cita.id_cita}/cerrar`, { version: 2, alumnos })).body.error.code).toBe('FECHA_PASADA');
    const sinHora = await comoCoord(`${cita.id_cita}/cerrar`, { version: 2, alumnos, ...lugar });
    expect(sinHora.body.error).toMatchObject({ code: 'DATO_OBLIGATORIO', field: 'hora_fin_real' });
    const { body } = await comoCoord(`${cita.id_cita}/cerrar`, {
      version: 2,
      alumnos,
      ...lugar,
      hora_fin_real: `${LUNES}T21:35:00`,
    });
    expect(body.data).toMatchObject({
      estado: 'POR_CONFIRMAR',
      hora_fin_real: `${LUNES}T21:35:00`,
      atraso: { motivo: 'El tutor no tiene señal' },
      cierre_por: { motivo: 'El tutor no tiene señal' },
    });
  });

  it('nadie vino: desde los 15 minutos, 50 % al alumno y al tutor, sin clase dictada', async () => {
    const cita = await s.crear({ alumnos: [s.alumnos[0], s.alumnos[1]] });
    await s.reloj(`${LUNES}T15:14:59`);
    expect((await comoTutor(`${cita.id_cita}/nadie-vino`, { version: 1 })).body.error.code).toBe(
      'AUN_NO_SE_PUEDE_MARCAR',
    );
    await s.reloj(`${LUNES}T15:15:00`);
    const { body } = await comoTutor(`${cita.id_cita}/nadie-vino`, { version: 1 });
    expect(body.data).toMatchObject({
      estado: 'NO_ASISTIO',
      numero_clase: 'CL-2027-0001',
      pago_tutor_cargo: '33.75',
      hora_inicio_real: null,
    });
    expect(body.data.alumnos.map((a: Fila) => a.cargo)).toEqual(['52.50', '52.50']);
    expect(await claseDe(cita)).toBeUndefined();
  });

  it('una clase pasada: solo coordinación, con motivo, y se registra dictada con sus horas', async () => {
    await s.reloj('2027-03-02T09:00:00');
    const { id_tutor: _, ...propia } = s.cita();
    const delTutor = await s.e.llamar('post', 'tutor/citas', propia, { usuario: s.ana });
    expect([delTutor.status, delTutor.body.error.choques[0].tipo]).toEqual([409, 'PASADO']);
    const deAdministracion = await s.e.llamar('post', 'agenda/citas', s.cita({ motivo_atraso: 'Se olvidó' }), {
      usuario: s.administracion,
    });
    expect(deAdministracion.body.error.choques[0].tipo).toBe('PASADO');
    const sinMotivo = await s.e.llamar('post', 'agenda/citas', s.cita(), { usuario: s.coordinacion });
    expect([sinMotivo.status, sinMotivo.body.error.field]).toEqual([400, 'motivo_atraso']);
    const vista = await s.e.ok('post', 'agenda/citas/revisar', s.cita(), { usuario: s.coordinacion });
    expect([vista.choques, vista.avisos.map((a: Fila) => a.tipo)]).toEqual([[], ['ATRASADA']]);

    const cita = await s.crear({ motivo_atraso: 'El tutor no la anotó' });
    expect(cita.atraso).toEqual({
      motivo: 'El tutor no la anotó',
      por: 'COORDINADOR_ACADEMICO Prueba',
      registrada: '2027-03-02T13:00:00Z',
    });
    expect(cita.acciones).toContain('REGISTRAR');
    const alumnos = [pago(s.alumnos[0])];
    const horas = { hora_inicio_real: `${LUNES}T15:05`, hora_fin_real: `${LUNES}T16:40` };
    const mala = await comoCoord(`${cita.id_cita}/registrar-dictada`, {
      version: 1,
      alumnos,
      ...lugar,
      ...horas,
      hora_fin_real: `${LUNES}T15:05`,
    });
    expect(mala.body.error.code).toBe('HORA_REAL_INVALIDA');
    const { body } = await comoCoord(`${cita.id_cita}/registrar-dictada`, { version: 1, alumnos, ...lugar, ...horas });
    expect(body.data).toMatchObject({
      estado: 'POR_CONFIRMAR',
      numero_clase: 'CL-2027-0001',
      hora_inicio_real: `${LUNES}T15:05:00`,
    });
    expect(body.data.atraso.motivo).toBe('El tutor no la anotó');
  });

  it('no registra clases pasadas en un periodo cerrado', async () => {
    await s.e.sql(
      `INSERT INTO contabilidad.periodo_contable (codigo, anio, mes, fecha_inicio, fecha_fin, estado, fecha_cierre, id_usuario_cierre)
       VALUES ('2027-02', 2027, 2, '2027-02-01', '2027-02-28', 'CERRADO', now(), $1)`,
      [s.contador],
    );
    const { status, body } = await s.e.llamar(
      'post',
      'agenda/citas',
      s.cita({ fecha: '2027-02-10', motivo_atraso: 'Se olvidó' }),
      {
        usuario: s.coordinacion,
      },
    );
    expect([status, body.error.code]).toEqual([409, 'PERIODO_CERRADO']);
  });

  it('el número no deja huecos si algo falla y empieza de nuevo cada año', async () => {
    await s.reloj('2027-12-31T08:00:00');
    const vieja = await s.crear({ fecha: '2027-12-31', hora_inicio: '20:30', hora_fin: '22:00' });
    const nueva = await s.crear({ fecha: '2028-01-03', hora_inicio: '08:00', hora_fin: '09:00' });
    await s.reloj('2027-12-31T20:30:00');
    await s.e.sql(`BEGIN; SELECT infraestructura.fn_siguiente_numero('CL', '2027-12-31'); ROLLBACK`);
    const una = await comoTutor(`${vieja.id_cita}/iniciar`, { version: 1 });
    await s.reloj('2027-12-31T22:00:00');
    await comoTutor(`${vieja.id_cita}/cerrar`, { version: 2, alumnos: [pago(s.alumnos[0])] });
    await s.reloj('2028-01-03T07:50:00');
    const dos = await comoTutor(`${nueva.id_cita}/iniciar`, { version: 1 });
    expect([una.body.data.numero_clase, dos.body.data.numero_clase]).toEqual(['CL-2027-0001', 'CL-2028-0001']);
  });

  it('valida lo declarado por alumno', async () => {
    const cita = await s.crear({ alumnos: [s.alumnos[0], s.alumnos[1]] });
    await s.reloj(`${LUNES}T15:00:00`);
    await comoTutor(`${cita.id_cita}/iniciar`, { version: 1 });
    await s.reloj(`${LUNES}T16:30:00`);
    const enviar = async (alumnos: Fila[]) =>
      (await comoTutor(`${cita.id_cita}/cerrar`, { version: 2, alumnos })).body.error;
    expect(await enviar([pago(s.alumnos[0])])).toMatchObject({ code: 'DATO_OBLIGATORIO', field: 'alumnos' });
    expect(await enviar([pago(s.alumnos[0]), pago(s.alumnos[2])])).toMatchObject({
      code: 'REFERENCIA_INEXISTENTE',
      index: 1,
    });
    expect(await enviar([pago(s.alumnos[0]), pago(s.alumnos[1], { qr: '10.00' })])).toMatchObject({
      field: 'referencia_qr',
      index: 1,
    });
    expect(await enviar([pago(s.alumnos[0]), pago(s.alumnos[1], { efectivo: '10.005' })])).toMatchObject({
      code: 'DATO_INVALIDO',
      field: 'efectivo',
      index: 1,
    });
  });

  it('observada → corregida, y solo entonces confirmada; todo queda en el historial', async () => {
    const { EstadoCitaService } = await import('../../src/modules/agenda/servicios/estado-cita.service');
    const estados = s.e.app.get(EstadoCitaService);
    const enTransaccion = (paso: 'observar' | 'confirmar' | 'devolver', id: string) =>
      s.e.db.transaction((manager) => estados[paso](manager, id, String(s.contador), 'El QR no aparece'));
    const cita = await s.crear();
    await s.reloj(`${LUNES}T15:00:00`);
    await comoTutor(`${cita.id_cita}/iniciar`, { version: 1 });
    await expect(enTransaccion('confirmar', cita.id_cita)).rejects.toThrow();
    await s.reloj(`${LUNES}T16:30:00`);
    await comoTutor(`${cita.id_cita}/cerrar`, { version: 2, alumnos: [pago(s.alumnos[0])] });
    await enTransaccion('observar', cita.id_cita);
    await s.reloj('2027-03-03T10:00:00');
    const abierto = (await comoTutor(`${cita.id_cita}/cierre`)).body.data;
    expect(abierto).toMatchObject({ observacion: 'El QR no aparece', hora_fin_real: `${LUNES}T16:30:00`, version: 4 });
    expect(abierto.alumnos[0].efectivo).toBe('105.00');
    const { body } = await comoTutor(`${cita.id_cita}/corregir`, {
      version: 4,
      alumnos: [pago(s.alumnos[0], { efectivo: '100.00', debe: '5.00' })],
    });
    expect(body.data).toMatchObject({
      estado: 'POR_CONFIRMAR',
      numero_clase: 'CL-2027-0001',
      hora_fin_real: `${LUNES}T16:30:00`,
    });
    await enTransaccion('confirmar', cita.id_cita);
    expect(await enTransaccion('devolver', cita.id_cita)).toBe('POR_CONFIRMAR');
    const historial = (await s.e.ok('get', `tutor/citas/${cita.id_cita}/historial`, undefined, {
      usuario: s.ana,
    })) as unknown as Fila[];
    expect(historial.map((v) => v.tipo)).toEqual([
      ...['CREADA', 'EN_CURSO', 'POR_CONFIRMAR', 'OBSERVADA', 'POR_CONFIRMAR', 'CONFIRMADA', 'POR_CONFIRMAR'],
    ]);
  });

  it('el descuento lo autoriza administración, con motivo y sin pasar del precio', async () => {
    const cita = await s.crear();
    const descontar = (cuerpo: Fila, usuario = s.administracion) =>
      s.e.llamar(
        'put',
        `agenda/citas/${cita.id_cita}/descuentos`,
        { id_estudiante: s.alumnos[0], ...cuerpo },
        { usuario },
      );
    expect((await descontar({ version: 1, monto: '10.00', motivo: 'Hermanos' }, s.coordinacion)).status).toBe(403);
    expect((await descontar({ version: 1, monto: '10.00' })).body.error.field).toBe('motivo');
    expect((await descontar({ version: 1, monto: '105.01', motivo: 'Hermanos' })).body.error.code).toBe(
      'DESCUENTO_MAYOR_AL_PRECIO',
    );
    const { body } = await descontar({ version: 1, monto: '10', motivo: 'Hermanos' });
    expect(body.data).toMatchObject({
      version: 2,
      alumnos: [{ precio: '105.00', descuento: { monto: '10.00', motivo: 'Hermanos' } }],
    });
    expect((await descontar({ version: 2, monto: '0.00', motivo: '' })).body.data.alumnos[0].descuento).toBeNull();
  });

  it('la clase de una cita solo se cambia desde el calendario', async () => {
    const cita = await s.crear();
    await s.reloj(`${LUNES}T15:00:00`);
    await comoTutor(`${cita.id_cita}/iniciar`, { version: 1 });
    const { id_clase } = await claseDe(cita);
    const { status, body } = await s.e.llamar(
      'patch',
      `servicios_educativos/clase-por-hora/${id_clase}`,
      { estado_operativo: 'CERRADA', hora_salida: `${LUNES}T16:00:00` },
      { usuario: s.coordinacion },
    );
    expect([status, body.error.code]).toEqual([409, 'CLASE_DE_LA_AGENDA']);
    // La ruta antigua del tutor tampoco se salta el cierre con su declaración.
    expect((await s.e.llamar('put', `tutor/clases/${id_clase}/cerrar`, {}, { usuario: s.ana })).status).toBe(409);
  });

  it('cerrar otro día una clase sin cita exige motivo y la deja marcada como atrasada', async () => {
    const [clase] = await s.e.sql(
      `INSERT INTO servicios_educativos.clase_por_hora (id_aula, id_estudiante, id_tutor, id_materia_tree, motivo, hora_llegada)
       VALUES ($1, $2, $3, $4, 'APOYO', '2027-02-26 15:00') RETURNING id_clase`,
      [s.aula, s.alumnos[0], s.tutorAna, s.materia],
    );
    const cerrar = (datos: Fila = {}) =>
      s.e.llamar(
        'patch',
        `servicios_educativos/clase-por-hora/${clase.id_clase}`,
        { estado_operativo: 'CERRADA', hora_salida: '2027-02-26T16:30:00', ...datos },
        { usuario: s.coordinacion },
      );
    const sin = await cerrar();
    expect([sin.status, sin.body.error.field]).toEqual([422, 'atraso_motivo']);
    expect((await cerrar({ atraso_motivo: 'Se cortó la luz' })).status).toBe(200);
    const leer = async () =>
      (
        await s.e.sql(
          `SELECT atraso_motivo, atraso_por, atraso_registrado FROM servicios_educativos.clase_por_hora WHERE id_clase = $1`,
          [clase.id_clase],
        )
      )[0];
    const marca = await leer();
    expect(marca).toMatchObject({ atraso_motivo: 'Se cortó la luz', atraso_por: String(s.coordinacion) });
    expect(marca.atraso_registrado).not.toBeNull();
    // Nadie borra la marca editando la clase después.
    await s.e.llamar(
      'patch',
      `servicios_educativos/clase-por-hora/${clase.id_clase}`,
      { atraso_motivo: 'Otro' },
      { usuario: s.coordinacion },
    );
    expect(await leer()).toEqual(marca);
    // Crearla ya cerrada es la misma puerta.
    const crear = (datos: Fila = {}) =>
      s.e.llamar(
        'post',
        'servicios_educativos/clase-por-hora',
        {
          ...{
            id_aula: s.aula,
            id_estudiante: s.alumnos[0],
            id_tutor: s.tutorAna,
            id_materia_tree: s.materia,
            motivo: 'APOYO',
          },
          ...{ hora_llegada: '2026-02-26T17:00:00', hora_salida: '2026-02-26T18:00:00', estado_operativo: 'CERRADA' },
          ...datos,
        },
        { usuario: s.coordinacion },
      );
    expect((await crear()).body.error.field).toBe('atraso_motivo');
    expect((await crear({ atraso_motivo: 'Faltó anotarla' })).status).toBe(201);
  });
});
