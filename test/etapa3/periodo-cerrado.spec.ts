import { Fila } from '../etapa1/entorno';
import { clave, crearEscenario, Escenario, pago } from './agenda';

jest.setTimeout(120000);

/**
 * Contabilidad puede cerrar el mes antes de su última clase. A las 20:00 de La Paz ya es el día
 * siguiente en UTC: el periodo se mira por el día de la clase, antes y después de esa hora.
 */
describe('Nada entra en un periodo cerrado', () => {
  let s: Escenario;
  let mes = 0;
  let ultimoDia: string;
  let siguiente: string;
  beforeAll(async () => {
    s = await crearEscenario('periodo_cerrado');
  });
  afterAll(() => s?.e.cerrar());
  // Un periodo cerrado no se borra: cada prueba usa su propio mes.
  beforeEach(async () => {
    mes += 1;
    await s.e.sql(`TRUNCATE servicios_educativos.cita, servicios_educativos.agenda_ocupacion CASCADE`);
    await s.e.sql(`DELETE FROM servicios_educativos.clase_por_hora`);
    const dia = (meses: number, numero: number) =>
      new Date(Date.UTC(2027, 2 + mes + meses, numero)).toISOString().slice(0, 10);
    ultimoDia = dia(1, 0);
    siguiente = dia(1, 1);
    await s.reloj(`${dia(0, 15)}T08:00:00`);
  });

  const como = (puerta: 'tutor' | 'agenda') => async (cita: Fila, ruta: string, cuerpo: Fila) => {
    const { status, body } = await s.e.llamar('post', `${puerta}/citas/${cita.id_cita}/${ruta}`, cuerpo, {
      usuario: puerta === 'tutor' ? s.ana : s.coordinacion,
      clave: clave(),
    });
    return { status, codigo: body.error?.code, data: body.data };
  };
  const tutor = como('tutor');
  const coordinacion = como('agenda');
  const cerrarMes = () =>
    s.e.sql(
      `INSERT INTO contabilidad.periodo_contable (codigo, anio, mes, fecha_inicio, fecha_fin, estado, fecha_cierre, id_usuario_cierre)
       SELECT to_char(d, 'YYYY-MM'), EXTRACT(YEAR FROM d), EXTRACT(MONTH FROM d), date_trunc('month', d)::date, d, 'CERRADO', now(), $2
         FROM (SELECT $1::date AS d) x`,
      [ultimoDia, s.contador],
    );
  const nocturna = () => s.crear({ fecha: ultimoDia, hora_inicio: '19:30', hora_fin: '21:00' });
  const enCurso = async () => {
    const cita = await nocturna();
    await s.reloj(`${ultimoDia}T19:30:00`);
    expect((await tutor(cita, 'iniciar', { version: 1 })).status).toBe(200);
    return cita;
  };
  const alumnos = () => [pago(s.alumnos[0])];
  const guardada = async (cita: Fila) =>
    (
      await s.e.sql(`SELECT estado, version_registro AS v FROM servicios_educativos.cita WHERE id_cita = $1`, [
        cita.id_cita,
      ])
    )[0];

  describe.each(['19:59:00', '20:01:00'])('a las %s del último día', (hora) => {
    const probar = async (cita: Fila, accion: () => Promise<{ codigo?: string }>) => {
      await s.reloj(`${ultimoDia}T${hora}`);
      await cerrarMes();
      const antes = await guardada(cita);
      expect((await accion()).codigo).toBe('PERIODO_CERRADO');
      expect(await guardada(cita)).toEqual(antes);
    };

    it('iniciar', async () => {
      const cita = await nocturna();
      await probar(cita, () => tutor(cita, 'iniciar', { version: 1 }));
    });
    it('cerrar', async () => {
      const cita = await enCurso();
      await probar(cita, () => tutor(cita, 'cerrar', { version: 2, alumnos: alumnos() }));
    });
    it('nadie vino', async () => {
      const cita = await nocturna();
      await probar(cita, () => tutor(cita, 'nadie-vino', { version: 1 }));
    });
    it('cancelar tarde, y deshacer una cancelación tardía', async () => {
      const cita = await nocturna();
      const otra = await s.crear({ fecha: ultimoDia, hora_inicio: '21:00', hora_fin: '22:00' });
      await s.reloj(`${ultimoDia}T${hora}`);
      const { data } = await coordinacion(otra, 'cancelar', { version: 1, motivo: 'AVISO_ALUMNO' });
      expect(data.citas[0].cancelacion.fuera_de_plazo).toBe(true);
      await probar(cita, () => coordinacion(cita, 'cancelar', { version: 1, motivo: 'AVISO_ALUMNO' }));
      const { body } = await s.e.llamar('post', `agenda/operaciones/${data.operacion.id}/deshacer`, undefined, {
        usuario: s.coordinacion,
      });
      expect(body.error?.code).toBe('PERIODO_CERRADO');
    });
    it('con el periodo abierto sí se inicia y se cierra', async () => {
      const cita = await nocturna();
      await s.reloj(`${ultimoDia}T${hora}`);
      expect((await tutor(cita, 'iniciar', { version: 1 })).status).toBe(200);
      await s.reloj(`${ultimoDia}T21:00:00`);
      const { data } = await tutor(cita, 'cerrar', { version: 2, alumnos: alumnos() });
      expect(data).toMatchObject({ estado: 'POR_CONFIRMAR', hora_inicio_real: `${ultimoDia}T${hora}` });
    });
  });

  it('corregir una observada, aunque ya sea otro mes', async () => {
    const { EstadoCitaService } = await import('../../src/modules/agenda/servicios/estado-cita.service');
    const cita = await enCurso();
    await s.reloj(`${ultimoDia}T21:00:00`);
    await tutor(cita, 'cerrar', { version: 2, alumnos: alumnos() });
    await s.e.db.transaction((manager) =>
      s.e.app.get(EstadoCitaService).observar(manager, cita.id_cita, String(s.contador), 'Falta el QR'),
    );
    await cerrarMes();
    await s.reloj(`${siguiente}T08:00:00`);
    const falta = [{ id: s.alumnos[0], falta: true, debe: '52.50' }];
    expect((await tutor(cita, 'corregir', { version: 4, alumnos: alumnos() })).codigo).toBe('PERIODO_CERRADO');
    expect((await tutor(cita, 'corregir', { version: 4, alumnos: falta })).codigo).toBe('PERIODO_CERRADO');
    expect(await guardada(cita)).toEqual({ estado: 'OBSERVADA', v: 4 });
  });

  it('registrar una clase dictada o que nadie vino, el mes siguiente', async () => {
    const cita = await nocturna();
    await cerrarMes();
    await s.reloj(`${siguiente}T08:00:00`);
    const lugar = { version: 1, motivo_en_lugar: 'No tenía señal' };
    const horas = { hora_inicio_real: `${ultimoDia}T19:30`, hora_fin_real: `${ultimoDia}T21:00` };
    const dictada = await coordinacion(cita, 'registrar-dictada', { ...lugar, ...horas, alumnos: alumnos() });
    expect(dictada.codigo).toBe('PERIODO_CERRADO');
    expect((await coordinacion(cita, 'nadie-vino', lugar)).codigo).toBe('PERIODO_CERRADO');
  });

  it('contabilidad no cierra el mes con una clase en curso; después sí', async () => {
    const cita = await enCurso();
    const [anio, numero] = ultimoDia.split('-').map(Number);
    const usuario = { usuario: s.contador };
    const [{ id_periodo }] = await s.e.sql(
      `INSERT INTO contabilidad.periodo_contable (codigo, anio, mes, fecha_inicio, fecha_fin, estado)
       VALUES ($1, $2, $3, $4, $5, 'ABIERTO') RETURNING id_periodo`,
      [ultimoDia.slice(0, 7), anio, numero, `${ultimoDia.slice(0, 7)}-01`, ultimoDia],
    );
    const cerrar = () =>
      s.e.llamar(
        'post',
        `contabilidad/reportes/periodos/${id_periodo}/cerrar`,
        { motivo_pendientes: 'Se revisa el lunes' },
        usuario,
      );
    const { status, body } = await cerrar();
    expect([status, body.message]).toEqual([409, expect.stringContaining('1 clase(s) del calendario en curso')]);
    await s.reloj(`${ultimoDia}T21:00:00`);
    expect((await tutor(cita, 'cerrar', { version: 2, alumnos: alumnos() })).status).toBe(200);
    expect((await cerrar()).status).toBeLessThan(300);
  });
});
