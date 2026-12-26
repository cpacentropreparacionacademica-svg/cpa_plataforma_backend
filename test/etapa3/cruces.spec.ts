import { Fila } from '../etapa1/entorno';
import { clave, crearEscenario, Escenario, LUNES, pago } from './agenda';

jest.setTimeout(180000);

describe('Rutas cruzadas a la vez', () => {
  let s: Escenario;
  beforeAll(async () => {
    s = await crearEscenario('cruces');
  });
  afterAll(() => s?.e.cerrar());

  const comoCoord = (ruta: string, cuerpo: unknown) =>
    s.e.llamar('post', `agenda/citas/${ruta}`, cuerpo, { usuario: s.coordinacion, clave: clave() });

  it('iniciar, cancelar, mover y «nadie vino» a la vez: gana uno y queda coherente', async () => {
    for (let i = 0; i < 8; i += 1) {
      const fecha = `2027-04-${String(5 + i).padStart(2, '0')}`;
      await s.reloj(`${fecha}T08:00:00`);
      const cita = await s.crear({ fecha });
      await s.reloj(`${fecha}T15:20:00`);
      const en = { motivo_en_lugar: 'Sin señal en el aula', version: 1 };
      const r = await Promise.all([
        comoCoord(`${cita.id_cita}/iniciar`, en),
        comoCoord(`${cita.id_cita}/cancelar`, { version: 1, motivo: 'ERROR_AGENDA' }),
        comoCoord(`${cita.id_cita}/nadie-vino`, en),
        s.e.llamar(
          'patch',
          `agenda/citas/${cita.id_cita}`,
          { version: 1, cambios: { hora_fin: '17:00' } },
          { usuario: s.coordinacion },
        ),
      ]);
      expect(r.map((x) => x.status).sort()).toEqual([200, 409, 409, 409]);
      const [c] = await s.e.sql(`SELECT estado, id_clase FROM servicios_educativos.cita WHERE id_cita = $1`, [
        cita.id_cita,
      ]);
      expect(Boolean(c.id_clase)).toBe(c.estado === 'EN_CURSO');
      if (c.id_clase)
        expect(
          (await comoCoord(`${cita.id_cita}/cerrar`, { ...en, version: 2, alumnos: [pago(s.alumnos[0])] })).status,
        ).toBe(200);
    }
  });

  it('el parte, la ruta antigua y la agenda a la vez no se esperan mutuamente', async () => {
    for (let i = 0; i < 6; i += 1) {
      const fecha = `2027-05-${String(3 + i).padStart(2, '0')}`;
      await s.reloj(`${fecha}T08:00:00`);
      const cita = await s.crear({ fecha });
      await s.reloj(`${fecha}T15:00:00`);
      const fila = (n: number, h: string, f: string): Fila => ({
        fecha_transaccion: fecha,
        id_estudiante: s.alumnos[n],
        id_tutor: s.tutorBeto,
        id_aula: s.aula2,
        id_materia_tree: s.materia,
        motivo_clase: 'APOYO',
        hora_ingreso: h,
        hora_salida: f,
        monto_cxc: 70,
      });
      const hora = (n: number, h: string, f: string) =>
        s.e.llamar(
          'post',
          'servicios_educativos/clase-por-hora',
          {
            id_aula: s.aula2,
            id_estudiante: s.alumnos[n],
            id_tutor: s.tutorBeto,
            id_materia_tree: s.materia,
            motivo: 'APOYO',
            hora_llegada: `${fecha}T${h}:00`,
            hora_salida: `${fecha}T${f}:00`,
            estado_operativo: 'CERRADA',
          },
          { usuario: s.coordinacion },
        );
      const r = await Promise.all([
        comoCoord(`${cita.id_cita}/iniciar`, { version: 1, motivo_en_lugar: 'Sin señal en el aula' }),
        s.e.llamar('post', 'contabilidad/venta-clase/registrar', fila(0, '08:00', '09:00'), { usuario: s.contador }),
        s.e.llamar('post', 'contabilidad/venta-clase/registrar', fila(1, '09:00', '10:00'), { usuario: s.contador }),
        hora(0, '10:00', '11:00'),
        hora(1, '11:00', '12:00'),
      ]);
      expect(r.map((x) => x.status)).toEqual([200, 201, 201, 201, 201]);
      const [{ id_clase }] = await s.e.sql(`SELECT id_clase FROM servicios_educativos.cita WHERE id_cita=$1`, [
        cita.id_cita,
      ]);
      await s.reloj(`${fecha}T16:30:00`);
      const cierre = await Promise.all([
        comoCoord(`${cita.id_cita}/cerrar`, {
          version: 2,
          motivo_en_lugar: 'Sin señal en el aula',
          alumnos: [pago(s.alumnos[0])],
        }),
        s.e.llamar(
          'patch',
          `servicios_educativos/clase-por-hora/${id_clase}`,
          { hora_salida: `${fecha}T15:30:00`, estado_operativo: 'CERRADA' },
          { usuario: s.coordinacion },
        ),
        s.e.llamar(
          'post',
          'contabilidad/venta-clase/registrar',
          { ...fila(0, '15:00', '16:30'), id_clase_por_hora: id_clase },
          { usuario: s.contador },
        ),
      ]);
      expect(cierre.map((x) => x.status)).toEqual([200, 409, 409]);
    }
  });

  it('precio y mitades en centavos exactos', async () => {
    await s.e.sql(`UPDATE servicios_educativos.tarifa_clase SET precio_hora = 33.33`);
    await s.e.sql(`UPDATE persona.persona_tutor SET pago_por_hora = 33.35`);
    await s.reloj('2027-06-07T08:00:00');
    const cita = await s.crear({ fecha: '2027-06-07', hora_fin: '15:45' });
    expect(cita.alumnos[0]).toMatchObject({ precio: '25.00', precio_si_falta: '12.50' });
    await s.reloj('2027-06-07T15:20:00');
    const r = await comoCoord(`${cita.id_cita}/nadie-vino`, { version: 1, motivo_en_lugar: 'Sin señal en el aula' });
    // 33,35 × 0,75 = 25,0125 → 25,01; la mitad, 12,505 → 12,51.
    expect(r.body.data).toMatchObject({ pago_tutor_cargo: '12.51', alumnos: [{ cargo: '12.50' }] });
  });

  it('las tres rutas de borrar y la medianoche', async () => {
    await s.reloj(`${LUNES}T08:00:00`);
    const b = await s.e.ok(
      'post',
      'agenda/bloqueos',
      { tipo: 'TUTOR', id_recurso: s.tutorBeto, desde: `${LUNES}T10:00`, hasta: `${LUNES}T11:00`, motivo: 'Médico' },
      { usuario: s.coordinacion },
    );
    const f = await s.e.ok(
      'post',
      'agenda/feriados',
      { fecha: '2027-03-19', nombre: 'Prueba' },
      { usuario: s.administracion },
    );
    const borrar = async (ruta: string, usuario: number) =>
      (await s.e.llamar('delete', ruta, undefined, { usuario })).status;
    expect([
      await borrar(`tutor/bloqueos/${b.bloqueo.id}`, s.ana),
      await borrar(`agenda/bloqueos/${b.bloqueo.id}`, s.ana),
      await borrar(`agenda/bloqueos/${b.bloqueo.id}`, s.contador),
      await borrar(`agenda/feriados/${f.id}`, s.ana),
      await borrar(`agenda/feriados/${f.id}`, s.contador),
      await borrar(`tutor/bloqueos/x`, s.ana),
    ]).toEqual([404, 403, 403, 403, 403, 404]);
    expect(
      [
        await borrar(`tutor/bloqueos/${b.bloqueo.id}`, s.beto),
        await borrar(`agenda/feriados/${f.id}`, s.administracion),
      ].every((x) => x < 300),
    ).toBe(true);
    const base = `INSERT INTO servicios_educativos.cita (id_tutor,id_aula,id_materia_tree,motivo,tarifa_tutor_hora,inicio,fin) VALUES (${s.tutorAna},${s.aula},${s.materia},'APOYO',10,`;
    await expect(s.e.sql(`${base}'2027-08-01 23:00','2027-08-02 00:30')`)).rejects.toThrow(/ck_cita_horas/);
    await s.e.sql(`${base}'2027-08-01 23:00','2027-08-02 00:00')`);
    await s.e.sql(`${base}'2027-08-02 00:00','2027-08-02 01:00')`);
    await expect(s.e.sql(`${base}'2027-08-01 23:30','2027-08-01 23:45')`)).rejects.toThrow(/ex_agenda_ocupacion/);
  });
});
