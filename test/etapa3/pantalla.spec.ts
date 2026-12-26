import { Fila } from '../etapa1/entorno';
import { clave, crearEscenario, Escenario, LUNES, pago } from './agenda';

jest.setTimeout(240000);

/** Lo que halló la pantalla al recorrer el motor real. */
describe('Lo que necesita la pantalla', () => {
  let s: Escenario;
  beforeAll(async () => {
    s = await crearEscenario('pantalla');
  });
  afterAll(() => s?.e.cerrar());
  beforeEach(async () => {
    await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion CASCADE`);
    await s.e.sql(`DELETE FROM servicios_educativos.clase_por_hora`);
    await s.e.sql(`DELETE FROM servicios_educativos.bloqueo_agenda`);
    await s.reloj(`${LUNES}T08:00:00`);
  });

  const tutor = (cita: Fila, ruta: string, cuerpo: Fila = {}) =>
    s.e.llamar('post', `tutor/citas/${cita.id_cita}/${ruta}`, cuerpo, { usuario: s.ana, clave: clave() });
  const coord = (cita: Fila, ruta: string, cuerpo: Fila = {}) =>
    s.e.llamar('post', `agenda/citas/${cita.id_cita}/${ruta}`, cuerpo, { usuario: s.coordinacion, clave: clave() });
  const estado = ({ status, body }: { status: number; body: Fila }) => [status, body.error?.code, body.error?.field];
  const enCurso = async () => {
    const cita = await s.crear();
    await s.reloj(`${LUNES}T15:00:00`);
    expect((await tutor(cita, 'iniciar', { version: 1 })).status).toBe(200);
    return cita;
  };
  const abrir = async (cita: Fila, hora: string) => {
    await s.reloj(`${LUNES}T${hora}:00`);
    return (await tutor(cita, 'cierre')).body.data;
  };
  const lunes = (hora: string) => `${LUNES}T${hora}:00`;

  describe('la hora de fin es la primera vez que se tocó terminar', () => {
    const alumnos = () => [pago(s.alumnos[0])];

    it('volver a abrir el cierre no la cambia, tampoco desde otra cuenta', async () => {
      const cita = await enCurso();
      expect((await abrir(cita, '16:06')).hora_fin_real).toBe(lunes('16:06'));
      const otra = await abrir(cita, '16:20');
      expect(otra.hora_fin_real).toBe(lunes('16:06'));
      expect((await coord(cita, 'cierre')).body.data.hora_fin_real).toBe(lunes('16:06'));
      const { body } = await tutor(cita, 'cerrar', { version: 2, id_cierre: otra.id_cierre, alumnos: alumnos() });
      expect(body.data).toMatchObject({
        hora_fin_real: lunes('16:06'),
        correccion_fin: null,
        fin_sin_confirmar: false,
      });
    });

    it.each([
      ['sin decir qué cierre', {}, '16:06', false],
      ['con la hora del celular, más tarde', { hora_fin_dispositivo: lunes('16:20') }, '16:06', false],
      ['con la hora del celular, antes: tocó sin señal', { hora_fin_dispositivo: lunes('16:02') }, '16:02', true],
    ])('cerrar %s', async (_caso, datos, fin, sinConfirmar) => {
      const cita = await enCurso();
      await abrir(cita, '16:06');
      await s.reloj(lunes('16:20'));
      const { body } = await tutor(cita, 'cerrar', { version: 2, alumnos: alumnos(), ...datos });
      expect(body.data).toMatchObject({ hora_fin_real: lunes(fin), fin_sin_confirmar: sinConfirmar });
    });

    it('el tutor la corrige el mismo día con un motivo, y queda registrado', async () => {
      const cita = await enCurso();
      const { id_cierre } = await abrir(cita, '16:06');
      await s.reloj(lunes('16:35'));
      const corregir = (datos: Fila) =>
        tutor(cita, 'cerrar', { version: 2, id_cierre, alumnos: alumnos(), hora_fin_real: lunes('16:30'), ...datos });
      expect(estado(await corregir({}))).toEqual([400, 'DATO_OBLIGATORIO', 'motivo_correccion']);
      const motivo_correccion = 'Seguimos con un ejercicio más';
      expect(estado(await corregir({ motivo_correccion, hora_fin_real: lunes('16:50') }))[1]).toBe(
        'HORA_REAL_INVALIDA',
      );
      const { status, body } = await corregir({ motivo_correccion });
      expect(status).toBe(200);
      const correccion_fin = { hora_anotada: lunes('16:06'), motivo: motivo_correccion };
      expect(body.data).toMatchObject({ hora_fin_real: lunes('16:30'), correccion_fin });
      const historial = (await s.e.ok('get', `agenda/citas/${cita.id_cita}/historial`, undefined, {
        usuario: s.contador,
      })) as unknown as Fila[];
      expect(historial[historial.length - 1]).toMatchObject({ tipo: 'POR_CONFIRMAR', datos: { correccion_fin } });
    });

    it('al otro día el tutor solo puede enviar la anotada; coordinación la corrige', async () => {
      const cita = await enCurso();
      await abrir(cita, '16:06');
      await s.reloj('2027-03-02T09:00:00');
      const cuerpo = { version: 2, alumnos: alumnos() };
      const otraHora = { hora_fin_real: lunes('16:30') };
      expect(
        estado(await tutor(cita, 'cerrar', { ...cuerpo, ...otraHora, motivo_correccion: 'Fue más larga' }))[1],
      ).toBe('FECHA_PASADA');
      const { body } = await coord(cita, 'cerrar', { ...cuerpo, ...otraHora, motivo_en_lugar: 'Me lo avisó' });
      expect(body.data).toMatchObject({
        hora_fin_real: lunes('16:30'),
        correccion_fin: { hora_anotada: lunes('16:06'), motivo: 'Me lo avisó' },
      });

      await s.reloj(`${LUNES}T18:00:00`);
      const otra = await s.crear({ hora_inicio: '18:00', hora_fin: '19:00' });
      await tutor(otra, 'iniciar', { version: 1 });
      await abrir(otra, '19:02');
      await s.reloj('2027-03-02T09:00:00');
      expect(
        (await tutor(otra, 'cerrar', { version: 2, alumnos: [pago(s.alumnos[0], { efectivo: '70.00' })] })).body.data
          .hora_fin_real,
      ).toBe(lunes('19:02'));
    });
  });

  describe('revisar dice lo mismo que guardar', () => {
    const revisar = (datos: Fila) => s.e.ok('post', 'agenda/citas/revisar', datos, { usuario: s.coordinacion });
    const tipos = ({ choques }: Fila) => choques.map((x: Fila) => x.tipo);
    const editar = (cita: Fila, cambios: Fila) =>
      s.e.llamar(
        'patch',
        `agenda/citas/${cita.id_cita}`,
        { version: 1, cambios },
        { usuario: s.coordinacion, clave: clave() },
      );

    it('el precio de cada alumno, con su propia tarifa', async () => {
      const [a, b] = s.alumnos;
      const [{ id }] = await s.e.sql(
        `INSERT INTO servicios_educativos.tarifa_clase (precio_hora, vigente_desde, id_estudiante) VALUES (50, '2020-01-01', $1)
         RETURNING id_tarifa_clase AS id`,
        [b],
      );
      const vista = await revisar(s.cita({ alumnos: [a, b] }));
      expect(vista).toMatchObject({
        precio_alumno: '105.00',
        alumnos: [
          { id: a, precio: '105.00', precio_si_falta: '52.50' },
          { id: b, precio: '75.00', precio_si_falta: '37.50' },
        ],
      });
      // Ya agendada conserva su precio aunque la tarifa cambie; al alargarla, vale la nueva.
      const cita = await s.crear({ alumnos: [a, b] });
      await s.e.sql(
        `UPDATE servicios_educativos.tarifa_clase SET estado_registro = 'Inactivo' WHERE id_tarifa_clase = $1`,
        [id],
      );
      const precios = async (datos: Fila) =>
        (await revisar({ id_cita: cita.id_cita, ...datos })).alumnos.map((x: Fila) => x.precio);
      expect(await precios({ motivo: 'EXAMEN' })).toEqual(['105.00', '75.00']);
      expect(await precios({ hora_fin: '17:00' })).toEqual(['140.00', '140.00']);
      const guardada = (await editar(cita, { hora_fin: '17:00' })).body.data.citas[0];
      expect(guardada.alumnos.map((x: Fila) => x.precio)).toEqual(['140.00', '140.00']);
    });

    it('bajo un bloqueo puesto después: editar sí, moverla dentro no', async () => {
      const cita = await s.crear();
      const bloqueo = { tipo: 'TUTOR', id_recurso: s.tutorAna, desde: `${LUNES}T14:00`, hasta: `${LUNES}T19:00` };
      await s.e.ok('post', 'agenda/bloqueos', { ...bloqueo, motivo: 'Médico' }, { usuario: s.coordinacion });
      const mover = { hora_inicio: '16:00', hora_fin: '17:30' };
      expect(tipos(await revisar({ id_cita: cita.id_cita, ...mover }))).toEqual(['BLOQUEO']);
      expect(estado(await editar(cita, mover))[1]).toBe('CHOQUE_DE_AGENDA');
      const alumnos = [s.alumnos[0], s.alumnos[1]];
      expect(tipos(await revisar({ id_cita: cita.id_cita, alumnos }))).toEqual([]);
      expect((await editar(cita, { alumnos })).status).toBe(200);
    });

    it('ya empezada: cambiar el aula sí, y el alumno que se agrega debe estar libre', async () => {
      const cita = await s.crear();
      await s.crear({ id_tutor: s.tutorBeto, id_aula: s.aula2, alumnos: [s.alumnos[1]] });
      await s.reloj(lunes('15:20'));
      const administracion = { usuario: s.administracion };
      const comoAdmin = (datos: Fila) =>
        s.e.ok('post', 'agenda/citas/revisar', { id_cita: cita.id_cita, ...datos }, administracion);
      const alumnos = [s.alumnos[0], s.alumnos[1]];
      expect(tipos(await comoAdmin({ alumnos }))).toEqual(['ALUMNO']);
      expect(estado(await editar(cita, { alumnos }))[1]).toBe('CHOQUE_DE_AGENDA');
      expect(tipos(await comoAdmin({ hora_inicio: '15:15' }))).toEqual(['PASADO']);
      const vista = await comoAdmin({ motivo: 'EXAMEN' });
      expect([vista.choques, vista.avisos]).toEqual([[], []]);
      const cambio = { version: 1, cambios: { motivo: 'EXAMEN' } };
      await s.e.ok('patch', `agenda/citas/${cita.id_cita}`, cambio, administracion);
    });
  });

  it('«nadie vino» de otro día: solo coordinación, con su motivo y la marca de atrasada', async () => {
    const cita = await s.crear();
    await s.reloj('2027-03-02T09:00:00');
    expect(estado(await tutor(cita, 'nadie-vino', { version: 1 }))[1]).toBe('FECHA_PASADA');
    const lugar = { version: 1, motivo_en_lugar: 'El tutor no tenía señal' };
    expect(estado(await coord(cita, 'nadie-vino', lugar))).toEqual([400, 'DATO_OBLIGATORIO', 'atraso_motivo']);
    const { status, body } = await coord(cita, 'nadie-vino', { ...lugar, atraso_motivo: 'Se avisó hoy' });
    expect(status).toBe(200);
    expect(body.data).toMatchObject({
      estado: 'NO_ASISTIO',
      atraso: { motivo: 'Se avisó hoy' },
      cierre_por: { motivo: 'El tutor no tenía señal' },
    });
  });

  it('CLASE_DE_LA_AGENDA trae la cita solo a quien puede verla', async () => {
    const cita = await s.crear();
    const hora = { hora_llegada: lunes('15:00'), hora_salida: lunes('16:30') };
    const clase = {
      ...{ id_aula: s.aula, id_estudiante: s.alumnos[0], id_tutor: s.tutorAna, id_materia_tree: s.materia },
      ...{ motivo: 'APOYO', estado_operativo: 'CERRADA', ...hora },
    };
    const RUTA = 'servicios_educativos/clase-por-hora';
    const deClase = (usuario: number) => s.e.llamar('post', RUTA, clase, { usuario });
    const deImportacion = (usuario: number) =>
      s.e.llamar('post', `${RUTA}/batch/process`, { mode: 'create', items: [clase] }, { usuario });
    const delParte = (usuario: number) =>
      s.e.llamar(
        'post',
        'contabilidad/venta-clase/registrar-batch',
        {
          fecha: LUNES,
          items: [
            {
              ...{ id_estudiante: s.alumnos[0], id_tutor: s.tutorAna, id_aula: s.aula, id_materia_tree: s.materia },
              ...{ hora_ingreso: '15:00', hora_salida: '16:30', motivo_clase: 'APOYO' },
              ...{ precio_unitario: 70, efectivo: 105 },
            },
          ],
        },
        { usuario, clave: clave() },
      );
    const conId = { code: 'CLASE_DE_LA_AGENDA', id_cita: cita.id_cita };
    const respuestas = [await deClase(s.coordinacion), await deImportacion(s.coordinacion), await delParte(s.contador)];
    expect(respuestas.map(({ body }) => body.error)).toMatchObject([conId, conId, conId]);

    // Un tutor con esa pantalla: la suya sí, la de otro no.
    await s.e.sql(
      `INSERT INTO seguridad.rol_permiso (id_rol, id_permiso)
       SELECT r.id_rol, p.id_permiso FROM seguridad.rol r, seguridad.permiso p
        WHERE r.codigo = 'TUTOR_DOCENTE' AND p.codigo = 'SERVICIOS_EDUCATIVOS.CLASE_POR_HORA.CREATE' ON CONFLICT DO NOTHING`,
    );
    await s.e.sql(
      `DELETE FROM seguridad.rol_permiso USING seguridad.rol r, seguridad.permiso p
        WHERE rol_permiso.id_rol = r.id_rol AND rol_permiso.id_permiso = p.id_permiso
          AND r.codigo = 'CONTADOR' AND p.codigo = 'SERVICIOS_EDUCATIVOS.CITA.READ'`,
    );
    expect((await deClase(s.ana)).body.error).toMatchObject(conId);
    for (const { status, body } of [await deClase(s.beto), await delParte(s.contador)]) {
      expect([status, body.error.code]).toEqual([409, 'CLASE_DE_LA_AGENDA']);
      expect(JSON.stringify(body)).not.toContain('id_cita');
    }
  });

  it('las opciones publican cuándo se pide atraso_motivo', async () => {
    const recurso = 'servicios_educativos/clase-por-hora';
    const opciones = await s.e.ok('get', `catalogos/opciones?recurso=${recurso}`, undefined, {
      usuario: s.coordinacion,
    });
    expect(opciones[recurso].reglas_de_fecha).toMatchObject([
      { anterior_a_hoy: 'hora_llegada', obligatorios: ['atraso_motivo'], minimo: 3, maximo: 200 },
    ]);
    // Quien solo conoce `reglas` no debe pedirlo en las clases de hoy.
    expect(JSON.stringify(opciones[recurso].reglas)).not.toContain('atraso_motivo');
  });

  it('una regla de la agenda se da de baja y vuelve a regir la anterior; la primera no', async () => {
    const usuario = { usuario: s.administracion };
    const RUTA = 'servicios_educativos/agenda-regla';
    const nueva = { vigente_desde: '2027-02-01', hora_cierre: '16:00' };
    const { id_agenda_regla } = await s.e.ok('post', RUTA, nueva, usuario);
    const agendar = () => s.e.llamar('post', 'agenda/citas', s.cita(), { usuario: s.coordinacion });
    expect(estado(await agendar())[1]).toBe('FUERA_DE_HORARIO');
    const baja = { estado_registro: 'Inactivo' };
    await s.e.ok('patch', `${RUTA}/${id_agenda_regla}`, baja, usuario);
    expect((await agendar()).status).toBe(201);
    // Se puede volver a poner una en esa fecha, y no quedan dos activas.
    await s.e.ok('post', RUTA, { ...nueva, hora_cierre: '22:00' }, usuario);
    const reactivar = await s.e.llamar('patch', `${RUTA}/${id_agenda_regla}`, { estado_registro: 'Activo' }, usuario);
    expect(reactivar.status).toBe(409);
    const [{ id }] = await s.e.sql(
      `SELECT id_agenda_regla AS id FROM servicios_educativos.agenda_regla ORDER BY vigente_desde LIMIT 1`,
    );
    expect((await s.e.llamar('patch', `${RUTA}/${id}`, baja, usuario)).status).toBe(422);
  });
});
