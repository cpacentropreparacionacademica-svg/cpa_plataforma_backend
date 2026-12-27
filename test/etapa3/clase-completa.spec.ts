import type { Fila } from '../etapa1/entorno';
import { crearUsuario } from '../etapa2/personas';
import { clave, crearEscenario, Escenario, LUNES } from './agenda';

jest.setTimeout(120000);

describe('Tema, nota, precio por alumno y repetición', () => {
  let s: Escenario;
  let nombre: string;
  let temas: Fila[];
  beforeAll(async () => {
    s = await crearEscenario('clase_completa');
    [{ nombre }] = await s.e.sql(`SELECT nombre FROM servicios_educativos.materia_tree WHERE id_tree = $1`, [
      s.materia,
    ]);
    temas = await s.e.sql(
      `SELECT id_tree::text AS id, tema, subtema FROM servicios_educativos.materia_tree
        WHERE nombre = $1 AND subtema <> 'General' ORDER BY id_tree LIMIT 2`,
      [nombre],
    );
  });
  afterAll(() => s?.e.cerrar());
  beforeEach(async () => {
    await s.reloj(`${LUNES}T08:00:00`);
    await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion CASCADE`);
    await s.e.sql(`DELETE FROM servicios_educativos.tarifa_clase WHERE id_materia_tree IS NOT NULL`);
  });

  const coord = () => ({ usuario: s.coordinacion });
  const pedir = (datos: Fila, usuario = s.coordinacion, puerta = 'agenda') =>
    s.e.llamar('post', `${puerta}/citas`, s.cita(datos), { usuario });
  const revisar = (datos: Fila, usuario = s.coordinacion) => s.e.ok('post', 'agenda/citas/revisar', datos, { usuario });
  const cambiar = (cita: Fila, cambios: Fila, mas: Fila = {}, usuario = s.coordinacion) =>
    s.e.llamar('patch', `agenda/citas/${cita.id_cita}`, { version: cita.version, ...mas, cambios }, { usuario });
  const ver = (id: string, usuario = s.coordinacion) => s.e.ok('get', `agenda/citas/${id}`, undefined, { usuario });
  const fechas = (citas: Fila[]) => citas.map(({ fecha }) => fecha.slice(5));
  const error = ({ status, body }: { status: number; body: Fila }) => [status, body.error?.code, body.error?.field];

  describe('tema', () => {
    it('la configuración da todas las filas activas y `materias` sigue igual', async () => {
      const { materias, temas: todos } = await s.e.ok('get', 'agenda/configuracion', undefined, coord());
      const [{ filas, distintas }] = await s.e.sql(
        `SELECT count(*)::int AS filas, count(DISTINCT nombre)::int AS distintas FROM servicios_educativos.materia_tree WHERE estado_registro IS NOT FALSE`,
      );
      expect([todos.length, materias.length]).toEqual([filas, distintas]);
      expect(materias).toContainEqual({ id: s.materia, nombre });
      expect(todos.find(({ materia }: Fila) => materia === nombre)).toEqual({
        ...{ id: s.materia, materia: nombre, tema: null, subtema: null },
      });
      expect(todos).toContainEqual({
        id: temas[0].id,
        materia: nombre,
        tema: temas[0].tema,
        subtema: temas[0].subtema,
      });
      const delTutor = await s.e.ok('get', 'tutor/configuracion', undefined, { usuario: s.ana });
      expect(delTutor.temas).toEqual(todos);
    });

    it('se agenda y se cambia con cualquiera, y se lee en la clase', async () => {
      const general = await s.crear();
      expect(general.materia).toEqual({ id: s.materia, nombre, tema: null, subtema: null });
      const { body } = await cambiar(general, { id_materia: temas[0].id });
      const [{ id, tema, subtema }] = temas;
      expect(body.data.citas[0].materia).toEqual({ id, nombre, tema, subtema });
      expect(error(await pedir({ id_materia: '999999', hora_inicio: '18:00', hora_fin: '19:00' }))).toEqual([
        ...[422, 'REFERENCIA_INEXISTENTE', 'id_materia'],
      ]);
    });

    it('se puede elegir solo el tema: cada uno tiene su fila sin subtema', async () => {
      const { temas: todos } = await s.e.ok('get', 'agenda/configuracion', undefined, coord());
      const sinSubtema = (una: Fila) =>
        todos.filter((t: Fila) => t.materia === una.materia && t.tema === una.tema && !t.subtema);
      expect(todos.filter((una: Fila) => sinSubtema(una).length !== 1)).toEqual([]);
      const [soloTema] = sinSubtema({ materia: nombre, tema: temas[0].tema });
      const cita = await s.crear({ id_materia: soloTema.id });
      expect(cita).toMatchObject({
        materia: { id: soloTema.id, nombre, tema: temas[0].tema, subtema: null },
        precio_alumno: '105.00',
      });
    });

    it('elegirlo no cambia la tarifa, ni vuelve a calcular el precio de una clase agendada', async () => {
      await s.e.sql(
        `INSERT INTO servicios_educativos.tarifa_clase (id_materia_tree, precio_hora, vigente_desde) VALUES ($1, 80, '2026-01-01')`,
        [s.materia],
      );
      const conTema = await s.crear({ id_materia: temas[0].id });
      expect(conTema.precio_alumno).toBe('120.00');
      await s.e.sql(`UPDATE servicios_educativos.tarifa_clase SET precio_hora = 100 WHERE id_materia_tree = $1`, [
        s.materia,
      ]);
      const previa = await revisar({ id_cita: conTema.id_cita, id_materia: temas[1].id });
      expect(previa.precio_alumno).toBe('120.00');
      const { body } = await cambiar(conTema, { id_materia: temas[1].id });
      expect(body.data.citas[0].precio_alumno).toBe('120.00');
      // Otra materia sí.
      const [{ id }] = await s.e.sql(
        `SELECT id_tree::text AS id FROM servicios_educativos.materia_tree WHERE nombre <> $1 ORDER BY id_tree LIMIT 1`,
        [nombre],
      );
      const otra = await cambiar(body.data.citas[0], { id_materia: id });
      expect(otra.body.data.citas[0].precio_alumno).toBe('105.00');
    });

    it('un tema distinto choca igual', async () => {
      await s.crear();
      const { status, body } = await pedir({ id_materia: temas[0].id, id_aula: s.aula2, alumnos: [s.alumnos[1]] });
      expect([status, body.error.choques[0].tipo]).toEqual([409, 'TUTOR']);
    });
  });

  describe('nota', () => {
    it('se guarda, se cambia y se quita; sin mandarla queda como está', async () => {
      const cita = await s.crear({ nota: '  Traer el examen anterior ' });
      expect(cita.nota).toBe('Traer el examen anterior');
      const igual = (await cambiar(cita, { motivo: 'EXAMEN' })).body.data.citas[0];
      expect(igual.nota).toBe('Traer el examen anterior');
      const otra = (await cambiar(igual, { nota: 'x'.repeat(300) })).body.data.citas[0];
      expect(otra.nota).toHaveLength(300);
      expect(error(await cambiar(otra, { nota: 'x'.repeat(301) }))).toEqual([400, 'DATO_INVALIDO', 'nota']);
      expect((await cambiar(otra, { nota: '' })).body.data.citas[0].nota).toBeNull();
    });

    it('la leen su tutor y coordinación, nadie más', async () => {
      const auditor = await crearUsuario(s.e, ['AUDITOR_LECTURA']);
      const { id_cita } = await s.crear({ nota: 'Repasar vectores' });
      expect((await ver(id_cita)).nota).toBe('Repasar vectores');
      expect((await s.e.ok('get', `tutor/citas/${id_cita}`, undefined, { usuario: s.ana })).nota).toBe(
        'Repasar vectores',
      );
      const { status, body } = await s.e.llamar('get', `agenda/citas/${id_cita}`, undefined, { usuario: auditor });
      if (status === 200) expect(body.data.nota).toBeNull();
      else expect(status).toBe(403);
    });

    it('sigue a la clase al reprogramar y vuelve al deshacer', async () => {
      const cita = await s.crear({ nota: 'Uno' });
      const cambio = (await cambiar(cita, { nota: 'Dos' })).body.data;
      const vuelta = await s.e.ok('post', `agenda/operaciones/${cambio.operacion.id}/deshacer`, {}, coord());
      expect(vuelta.citas[0].nota).toBe('Uno');
      const cuerpo = { version: vuelta.citas[0].version, motivo: 'Feriado', fecha: '2027-03-02' };
      const { citas } = await s.e.ok(
        'post',
        `agenda/citas/${cita.id_cita}/reprogramar`,
        { ...cuerpo, hora_inicio: '15:00', hora_fin: '16:30' },
        coord(),
      );
      expect(citas.map((c: Fila) => c.nota)).toEqual(['Uno', 'Uno']);
    });

    it('deshacer lo que anotó la versión anterior conserva la nota', async () => {
      const cita = await s.crear({ nota: 'Uno' });
      const { operacion } = (await cambiar(cita, { motivo: 'EXAMEN' })).body.data;
      await s.e.sql(
        `UPDATE servicios_educativos.cita_operacion SET antes = antes #- '{citas,0,antes,nota}' WHERE id_operacion = $1`,
        [operacion.id],
      );
      const { citas } = await s.e.ok('post', `agenda/operaciones/${operacion.id}/deshacer`, {}, coord());
      expect(citas[0]).toMatchObject({ nota: 'Uno', motivo: 'APOYO' });
    });
  });

  describe('precio acordado', () => {
    const acuerdo = (total: string, i = 0, mas: Fila = {}) => ({
      ...{
        id_estudiante: s.alumnos[i],
        total_acordado: total,
        motivo_rebaja: 'OTRO',
        detalle_rebaja: 'Viene de lejos',
      },
      ...mas,
    });

    it('al crear: hasta el límite rige y lo que pasa espera autorización, en cada clase', async () => {
      const datos = { alumnos: s.alumnos.slice(0, 3), acuerdos: [acuerdo('90'), acuerdo('70', 1)] };
      const previa = await revisar(
        s.cita({ ...datos, acuerdos: datos.acuerdos.map(({ motivo_rebaja: _, ...a }) => a) }),
      );
      expect(previa.alumnos).toMatchObject([
        { precio: '105.00', total_acordado: '90.00', por_autorizar: '0.00' },
        { precio: '105.00', total_acordado: '70.00', por_autorizar: '14.00' },
        { precio: '105.00', total_acordado: '105.00', por_autorizar: '0.00' },
      ]);
      const { body } = await pedir({ ...datos, repeticion: { dias: [1], hasta: '2027-03-08' } });
      expect(body.data.citas).toHaveLength(2);
      for (const { alumnos } of body.data.citas) {
        expect(alumnos.map((a: Fila) => [a.total_acordado, a.descuento?.por_autorizar ?? null])).toEqual([
          ['90.00', '0.00'],
          ['70.00', '14.00'],
          ['105.00', null],
        ]);
      }
    });

    it('al editar reemplaza lo anterior, llega a la serie y el precio de lista lo quita', async () => {
      const { citas } = (await pedir({ acuerdos: [acuerdo('90')], repeticion: { dias: [1], hasta: '2027-03-15' } }))
        .body.data;
      const menos = await cambiar(citas[1], { acuerdos: [acuerdo('100')] }, { alcance: 'SIGUIENTES' });
      const totales = (filas: Fila[]) => filas.map(({ alumnos }) => alumnos[0].total_acordado);
      expect(totales([await ver(citas[0].id_cita), ...menos.body.data.citas.slice(-2)])).toEqual([
        ...['90.00', '100.00', '100.00'],
      ]);
      const sin = await cambiar(citas[0], { acuerdos: [{ id_estudiante: s.alumnos[0], total_acordado: '105' }] });
      const [primera] = sin.body.data.citas.filter((c: Fila) => c.id_cita === citas[0].id_cita);
      expect(primera.alumnos[0]).toMatchObject({ total_acordado: '105.00', descuento: null });
    });

    it('dos personas acuerdan otro precio a la vez: queda uno solo, entero', async () => {
      const cita = await s.crear();
      const respuestas = await Promise.all(
        ['100', '95', '90'].map((total) => cambiar(cita, { acuerdos: [acuerdo(total)] })),
      );
      expect(respuestas.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
      const gano = respuestas.find(({ status }) => status === 200)?.body.data.citas[0].alumnos[0].total_acordado;
      expect((await ver(cita.id_cita)).alumnos[0].total_acordado).toBe(gano);
    });

    it('si la clase se acorta, el acuerdo nuevo vale sobre el precio nuevo', async () => {
      const cita = await s.crear({ acuerdos: [acuerdo('40')] });
      const corta = { hora_fin: '15:45' };
      expect(error(await cambiar(cita, corta))).toEqual([422, 'DESCUENTO_MAYOR_AL_PRECIO', 'hora_fin']);
      const { body } = await cambiar(cita, { ...corta, acuerdos: [acuerdo('45')] });
      expect(body.data.citas[0].alumnos[0]).toMatchObject({ precio: '52.50', total_acordado: '45.00' });
    });

    it('pide motivo y total posible, y dice de quién es el error', async () => {
      const casos: Array<[Fila[], unknown[]]> = [
        [[acuerdo('90', 0, { motivo_rebaja: null })], [400, 'DATO_OBLIGATORIO', 'motivo_rebaja']],
        [[acuerdo('90', 0, { detalle_rebaja: null })], [400, 'DATO_OBLIGATORIO', 'detalle_rebaja']],
        [[acuerdo('106')], [422, 'ACORDADO_MAYOR_AL_PRECIO', 'total_acordado']],
        [[acuerdo('90', 3)], [422, 'REFERENCIA_INEXISTENTE', 'acuerdos']],
        [
          [acuerdo('90'), acuerdo('80')],
          [400, 'DATO_INVALIDO', 'acuerdos'],
        ],
        [[acuerdo('-1')], [400, 'DATO_INVALIDO', 'total_acordado']],
      ];
      for (const [acuerdos, esperado] of casos) expect(error(await pedir({ acuerdos }))).toEqual(esperado);
      const [{ n }] = await s.e.sql(`SELECT count(*)::int AS n FROM servicios_educativos.cita`);
      expect(n).toBe(0);
    });

    it('sin permiso para acordar rebajas no se guarda nada', async () => {
      const sinPermiso = await crearUsuario(s.e, ['COORDINADOR_ACADEMICO']);
      await s.e.sql(
        `INSERT INTO seguridad.usuario_permiso (id_persona, id_permiso, permitido)
         SELECT $1, id_permiso, false FROM seguridad.permiso WHERE codigo = 'SERVICIOS_EDUCATIVOS.DESCUENTO.ACORDAR'`,
        [sinPermiso],
      );
      expect(error(await pedir({ acuerdos: [acuerdo('90')] }, sinPermiso))).toEqual([403, 'SIN_PERMISO', 'acuerdos']);
      expect((await pedir({}, sinPermiso)).status).toBe(201);
      const { id_tutor: _tutor, ...suya } = s.cita({
        acuerdos: [acuerdo('90')],
        hora_inicio: '18:00',
        hora_fin: '19:30',
      });
      const delTutor = await s.e.ok('post', 'tutor/citas', suya, { usuario: s.ana });
      expect(delTutor.citas[0].alumnos[0].total_acordado).toBe('90.00');
    });
  });

  describe('repetición', () => {
    const crear = async (repeticion: Fila, datos: Fila = {}) => (await pedir({ repeticion, ...datos })).body.data.citas;

    it('cada dos semanas hasta una fecha', async () => {
      const citas = await crear({ dias: [1, 4], cada_semanas: 2, termina: { fecha: '2027-04-01' } });
      expect(fechas(citas)).toEqual(['03-01', '03-04', '03-15', '03-18', '03-29', '04-01']);
      expect(citas[0].serie).toMatchObject({
        ...{ dias: [1, 4], hasta: '2027-04-01', cada_semanas: 2, termina: { fecha: '2027-04-01' } },
        texto: 'Cada 2 semanas: lunes y jueves de 15:00 a 16:30, hasta el 01/04/2027',
        programadas_total: 6,
      });
    });

    it('tras un número de clases: lo saltado no cuenta', async () => {
      const repeticion = { dias: [1], termina: { tras: 4 }, excepto: ['2027-03-08'] };
      expect(await revisar(s.cita({ repeticion }))).toMatchObject({ total_clases: 4 });
      const citas = await crear(repeticion);
      expect(fechas(citas)).toEqual(['03-01', '03-15', '03-22', '03-29']);
      expect(citas[0].serie).toMatchObject({
        ...{ hasta: '2027-03-29', cada_semanas: 1, termina: { tras: 4 } },
        texto: 'Cada semana: lunes de 15:00 a 16:30, 4 clases',
      });
    });

    it('una web anterior manda `hasta` y recibe lo mismo que siempre', async () => {
      const citas = await crear({ dias: [3], hasta: '2027-03-10', excepto: [] });
      expect(fechas(citas)).toEqual(['03-01', '03-03', '03-10']);
      expect(citas[0].serie).toMatchObject({ dias: [1, 3], hasta: '2027-03-10', cada_semanas: 1 });
    });

    it('dice qué falta o sobra', async () => {
      const casos: Array<[Fila, unknown[]]> = [
        [{ dias: [1] }, [400, 'DATO_OBLIGATORIO', 'hasta']],
        [{ dias: [1], termina: {} }, [400, 'DATO_OBLIGATORIO', 'hasta']],
        [{ dias: [1], termina: { fecha: '2027-03-29', tras: 3 } }, [400, 'DATO_INVALIDO', 'termina']],
        [{ dias: [1], cada_semanas: 9, hasta: '2027-03-29' }, [400, 'DATO_INVALIDO', 'cada_semanas']],
        [{ dias: [1], termina: { tras: 0 } }, [400, 'DATO_INVALIDO', 'tras']],
        [{ dias: [1], termina: { tras: 121 } }, [422, 'SERIE_MUY_LARGA', 'tras']],
        [{ dias: [1], cada_semanas: 8, termina: { tras: 20 } }, [422, 'SERIE_MUY_LARGA', 'tras']],
        [{ dias: [1], termina: { fecha: '2027-02-22' } }, [422, 'REGLA_NO_CUMPLIDA', 'hasta']],
      ];
      for (const [repeticion, esperado] of casos) expect(error(await pedir({ repeticion }))).toEqual(esperado);
    });

    it('una clase suelta pasa a repetirse', async () => {
      const cita = await s.crear();
      const { body } = await cambiar(cita, { repeticion: { dias: [1], cada_semanas: 3, termina: { tras: 3 } } });
      expect(fechas(body.data.citas)).toEqual(['03-01', '03-22', '04-12']);
      expect(body.data.citas[0].serie).toMatchObject({ cada_semanas: 3, termina: { tras: 3 } });
    });

    it('al partirla, la nueva conserva cada cuánto va, y deshacer devuelve la de antes', async () => {
      const citas = await crear({ dias: [1], cada_semanas: 2, termina: { tras: 5 } });
      const { body } = await cambiar(citas[2], { hora_inicio: '17:00', hora_fin: '18:30' }, { alcance: 'SIGUIENTES' });
      const de = (i: number) => ver(citas[i].id_cita);
      expect((await de(0)).serie).toMatchObject({ cada_semanas: 2, termina: { fecha: '2027-03-15' } });
      expect((await de(2)).serie).toMatchObject({ cada_semanas: 2, termina: { tras: 3 }, hasta: '2027-04-26' });
      await s.e.ok('post', `agenda/operaciones/${body.data.operacion.id}/deshacer`, {}, coord());
      expect((await de(4)).serie).toEqual({ ...citas[4].serie });
    });

    it('correrla entera no puede dejar sus días en semanas distintas', async () => {
      const citas = await crear({ dias: [1, 4], cada_semanas: 2, termina: { tras: 4 } });
      const corrida = await cambiar(citas[0], { fecha: '2027-03-05' }, { alcance: 'TODAS' });
      expect(error(corrida)).toEqual([422, 'REGLA_NO_CUMPLIDA', 'fecha']);
      expect((await cambiar(citas[0], { fecha: '2027-03-03' }, { alcance: 'TODAS' })).status).toBe(200);
    });

    it('enviar dos veces lo mismo crea una sola serie', async () => {
      const cuerpo = s.cita({ repeticion: { dias: [1], cada_semanas: 2, termina: { tras: 3 } } });
      const envio = { usuario: s.coordinacion, clave: clave() };
      const respuestas = await Promise.all([1, 2, 3].map(() => s.e.llamar('post', 'agenda/citas', cuerpo, envio)));
      expect(new Set(respuestas.map(({ body }) => body.data?.citas[0].id_cita).filter(Boolean)).size).toBe(1);
      const [{ n }] = await s.e.sql(`SELECT count(*)::int AS n FROM servicios_educativos.cita`);
      expect(n).toBe(3);
    });
  });
});
