import type { Fila } from '../etapa1/entorno';
import { pago } from '../etapa3/agenda';
import { claseQueInicioSola } from './inicio-solo';

jest.setTimeout(300000);

/** Cuando el tutor sí la dio, quitar el inicio no le quita su clase. */
const { s, f, sola, cambiar, cancelar, deshacer, clases } = claseQueInicioSola('quitar_inicio_limites');

describe('Con el cierre', () => {
  it('empezado por el tutor: ya no se cancela ni se cambia', async () => {
    const cita = await sola();
    expect((await s.actuar('tutor', cita, 'cierre', {})).status).toBeLessThan(300);
    expect((await cancelar(cita)).body.error.code).toBe('CIERRE_EMPEZADO');
    expect((await cambiar(cita, { id_tutor: s.tutorBeto })).body.error.code).toBe('CIERRE_EMPEZADO');
    const vista = await s.e.ok('get', `agenda/citas/${cita.id_cita}`, undefined, { usuario: s.coordinacion });
    expect(vista.acciones).not.toContain('CANCELAR');
  });

  it('abierto por coordinación, por mirar: no impide nada y no deja rastro en el cierre de después', async () => {
    const cita = await sola();
    const abierto = await s.actuar('agenda', cita, 'cierre', {});
    expect(abierto.status).toBeLessThan(300);
    const vista = await s.e.ok('get', `agenda/citas/${cita.id_cita}`, undefined, { usuario: s.coordinacion });
    expect(vista.acciones).toEqual(expect.arrayContaining(['EDITAR', 'REPROGRAMAR', 'CANCELAR']));
    expect((await cambiar(cita, { id_aula: s.aula2 })).status).toBe(200);
    await s.vuelta();

    // El tutor sí llegó: cierra a su hora, no a la que se anotó al mirar.
    await s.reloj(`${f.dia}T16:30:00`);
    const { version } = await s.estado(cita);
    const cierre = await s.actuar('tutor', cita, 'cierre', {});
    expect(cierre.body.data.hora_fin_real).toBe(`${f.dia}T16:30:00`);
    const { status, body } = await s.actuar('tutor', cita, 'cerrar', {
      ...{ version, id_cierre: cierre.body.data.id_cierre, alumnos: [pago(s.alumnos[0])] },
    });
    expect([status, body.data.estado, body.data.hora_fin_real]).toEqual([200, 'POR_CONFIRMAR', `${f.dia}T16:30:00`]);
  });

  it('abierto por coordinación: también se cancela', async () => {
    const cita = await sola();
    await s.actuar('agenda', cita, 'cierre', {});
    expect((await cancelar(cita)).status).toBe(200);
  });

  it('el tutor lo abre justo cuando coordinación cancela: gana uno, entero', async () => {
    const abrir = (cita: Fila) => s.actuar('tutor', cita, 'cierre', {});
    for (const primero of ['tutor', 'coordinación']) {
      const cita = await sola(primero === 'tutor' ? {} : { id_aula: s.aula2, alumnos: [s.alumnos[1]] });
      const [apertura, cancelacion] =
        primero === 'tutor'
          ? await Promise.all([abrir(cita), cancelar(cita)])
          : (await Promise.all([cancelar(cita), abrir(cita)])).reverse();
      const abrio = apertura.status < 300;
      expect(cancelacion.status).toBe(abrio ? 409 : 200);
      expect((await s.estado(cita)).estado).toBe(abrio ? 'EN_CURSO' : 'CANCELADA');
      const [{ cierres }] = await s.e.sql(
        `SELECT COUNT(*)::int AS cierres FROM servicios_educativos.cita_cierre WHERE id_cita = $1`,
        [cita.id_cita],
      );
      expect(cierres).toBe(abrio ? 1 : 0);
      // La siguiente vuelta del bucle usa otro día, con el tutor libre.
      f.dia = new Date(Date.parse(f.dia) + 86_400_000).toISOString().slice(0, 10);
      await s.reloj(`${f.dia}T08:00:00`);
    }
  });

  it('en el mismo segundo que el tutor cierra: gana uno, entero', async () => {
    const cita = await sola();
    const [cierre, cancelacion] = await Promise.all([
      s.actuar('tutor', cita, 'cerrar', { version: 2, alumnos: [pago(s.alumnos[0], { efectivo: '105.00' })] }),
      cancelar(cita),
    ]);
    expect([cierre.status, cancelacion.status].sort()).toEqual([200, 409]);
    const { estado } = await s.estado(cita);
    expect([estado, (await clases())[0].estado]).toEqual(
      cierre.status === 200 ? ['POR_CONFIRMAR', 'CERRADA'] : ['CANCELADA', 'ANULADA'],
    );
  });
});

describe('Pasada su hora de fin', () => {
  it('no se edita si la hora nueva también pasó, y el tutor la cierra', async () => {
    const cita = await sola();
    await s.reloj(`${f.dia}T16:40:00`);
    for (const cambios of [{ id_aula: s.aula2 }, { hora_inicio: '14:30', hora_fin: '16:00' }]) {
      const { status, body } = await cambiar(cita, cambios);
      expect([status, body.error.code, body.error.field]).toEqual([422, 'HORA_YA_PASO', 'hora_fin']);
    }
    expect(await s.estado(cita)).toMatchObject({ estado: 'EN_CURSO', version: 2, iniciada_sola: true });
    const cierre = await s.actuar('tutor', cita, 'cerrar', { version: 2, alumnos: [pago(s.alumnos[0])] });
    expect([cierre.status, cierre.body.data.estado]).toEqual([200, 'POR_CONFIRMAR']);
  });

  it('sí se pasa a más tarde, y se reprograma: es lo que dicen sus acciones', async () => {
    const cita = await sola();
    await s.reloj(`${f.dia}T16:40:00`);
    const vista = await s.e.ok('get', `agenda/citas/${cita.id_cita}`, undefined, { usuario: s.coordinacion });
    expect(vista.acciones).toEqual(expect.arrayContaining(['EDITAR', 'REPROGRAMAR', 'CANCELAR']));
    expect((await cambiar(cita, { hora_inicio: '17:00', hora_fin: '18:30' })).status).toBe(200);
    await s.a(`${f.dia}T17:00:10`);
    const { version } = await s.estado(cita);
    await s.reloj(`${f.dia}T18:40:00`);
    const manana = new Date(Date.parse(f.dia) + 86_400_000).toISOString().slice(0, 10);
    const { status } = await s.actuar('agenda', cita, 'reprogramar', {
      ...{ version, fecha: manana, hora_inicio: '15:00', hora_fin: '16:30', motivo: 'El tutor no llegó' },
    });
    expect(status).toBeLessThan(300);
  });

  it('antes de su fin tampoco se lleva a una hora que ya pasó', async () => {
    const cita = await sola();
    expect((await cambiar(cita, { hora_inicio: '13:00', hora_fin: '14:30' })).body.error.code).toBe('HORA_YA_PASO');
    expect((await s.estado(cita)).estado).toBe('EN_CURSO');
  });

  it('no se deshace un cambio si la clase volvería a una hora que ya pasó', async () => {
    const cita = await sola();
    await s.reloj(`${f.dia}T16:29:00`);
    const { body } = await cambiar(cita, { hora_fin: '17:00' });
    await s.vuelta();
    await s.reloj(`${f.dia}T16:31:00`);
    const vuelta = await deshacer(body.data.operacion.id);
    expect([vuelta.status, JSON.stringify(vuelta.body)]).toEqual([409, expect.stringContaining('ya pasó')]);
    expect((await s.estado(cita)).estado).toBe('EN_CURSO');
  });
});
