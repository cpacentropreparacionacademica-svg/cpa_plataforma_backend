import { readFileSync } from 'fs';
import { sumarDias } from '../../src/modules/agenda/dominio/fechas';
import { clave } from '../etapa3/agenda';
import { fallo, hecho } from '../etapa8/calendario';
import { clasesRaras } from './clases';

jest.setTimeout(300000);
const s = clasesRaras('raros_cursos');

describe('Dar de baja un curso', () => {
  const guardar = (curso: string, estado_registro: boolean) =>
    s.e.llamar(...(['put', `servicios_educativos/curso-version/${curso}`, { estado_registro }] as const), {
      usuario: s.administracion,
    });

  it('con clases por dar no se puede: primero se cancelan', async () => {
    const curso = await s.curso({ fecha_inicio: s.dia, fecha_fin: sumarDias(s.dia, 20) });
    const [primera, segunda] = await s.clases(curso);
    const no = await guardar(curso, false);
    expect(fallo(no)).toEqual([409, 'CURSO_CON_CLASES', 'estado_registro']);
    expect(no.body.message).toMatch(/^Cancela primero sus clases: le quedan 3 por dar desde el /);
    // Tampoco con la última a medio dar.
    hecho(await s.cancelar(segunda.id, { alcance: 'SIGUIENTES' }));
    await s.las('08:30:00', primera.fecha);
    expect((await guardar(curso, false)).body.message).toMatch(/le queda una por dar/);
    hecho(await s.cancelar(primera.id));
    hecho(await guardar(curso, false));
  });

  it('el que ya terminó se da de baja, y otro cambio no pregunta nada', async () => {
    const curso = await s.curso({ fecha_inicio: s.dia, fecha_fin: sumarDias(s.dia, 6) });
    hecho(await guardar(curso, true));
    await s.las('12:00:00', sumarDias(s.dia, 7));
    hecho(await guardar(curso, false));
  });

  it('las clases de uno que ya estaba de baja se pueden abrir y cancelar', async () => {
    const curso = await s.curso({ fecha_inicio: s.dia, fecha_fin: sumarDias(s.dia, 6) });
    await s.e.sql(`ALTER TABLE servicios_educativos.curso_version DISABLE TRIGGER USER`);
    await s.e.sql(`UPDATE servicios_educativos.curso_version SET estado_registro = false WHERE id_curso_version = $1`, [
      curso,
    ]);
    await s.e.sql(`ALTER TABLE servicios_educativos.curso_version ENABLE TRIGGER USER`);
    const [clase] = await s.clases(curso);
    expect((await s.ficha(clase.id)).acciones).toContain('CANCELAR');
    hecho(await s.cancelar(clase.id));
    expect((await s.clases(curso))[0].estado).toBe('Cancelada');
  });
});

describe('Cambia el pago por hora del tutor', () => {
  const pago = (monto: number) =>
    s.e.sql(`UPDATE persona.persona_tutor SET pago_por_hora = $2 WHERE id_tutor = $1`, [s.tutorAna, monto]);
  const asistio = (clase: string, estado_asistencia = 'Asistió') =>
    s.e.ok(
      'put',
      `agenda/cursos/sesiones/${clase}/asistencia`,
      { asistencias: [{ id_estudiante: Number(s.alumnos[0]), estado_asistencia }] },
      { usuario: s.coordinacion },
    );
  const curso = async () => {
    const id = await s.curso({ fecha_inicio: s.dia, fecha_fin: sumarDias(s.dia, 13) });
    await s.matricular(id, s.alumnos[0]);
    return s.clases(id);
  };
  const hasta = () => sumarDias(s.dia, 13);
  afterEach(() => pago(45));

  it('lo ya dado queda con el de entonces; lo que falta, con el nuevo', async () => {
    const [una, otra] = await curso();
    await s.las('10:05:00', una.fecha);
    const { version } = await s.ficha(una.id);
    await asistio(una.id);
    // Anotar la asistencia no cambia la versión de la clase.
    expect((await s.ficha(una.id)).version).toBe(version);
    await pago(60);
    expect(await s.porPagar(s.tutorAna, hasta())).toEqual([{ minutos: 120, importe: '90.00' }]);
    await asistio(una.id, 'Tardanza');
    await s.las('10:05:00', otra.fecha);
    await asistio(otra.id);
    const importes = (await s.porPagar(s.tutorAna, hasta())).map(({ importe }) => importe);
    expect(importes).toEqual(['90.00', '120.00']);
    const lista = hecho(await s.conta('liquidaciones', { id_tutor: s.tutorAna, desde: s.dia, hasta: otra.fecha }));
    expect(lista.total).toBe('210.00');
  });

  it('también la que se marca dictada; y si pasa a otro tutor, vale lo de ese tutor', async () => {
    const [una] = await curso();
    await s.las('10:05:00', una.fecha);
    hecho(await s.pantalla('patch', { estado: 'Dictada' }, una.id));
    await pago(60);
    expect(await s.porPagar(s.tutorAna, hasta())).toEqual([{ minutos: 120, importe: '90.00' }]);
    hecho(await s.pantalla('patch', { id_tutor: Number(s.tutorBeto) }, una.id));
    expect(await s.porPagar(s.tutorAna, hasta())).toEqual([]);
    expect(await s.porPagar(s.tutorBeto, hasta())).toHaveLength(1);
  });

  it('al migrar, lo dado queda con lo que se pagó o con el pago de ese día, y repetirla no lo cambia', async () => {
    const [una, otra] = await curso();
    for (const clase of [una, otra]) {
      await s.las('10:05:00', clase.fecha);
      await asistio(clase.id);
    }
    hecho(await s.conta('liquidaciones', { id_tutor: s.tutorAna, desde: s.dia, hasta: una.fecha }));
    await s.e.sql(`DELETE FROM servicios_educativos.clase_curso_pago`);
    await pago(60);
    const migrar = () => s.e.sql(readFileSync('docs/db/migrations/117_clases_que_no_traban.sql', 'utf8'));
    const fijo = async () =>
      s.e.sql(
        `SELECT pago_hora::text AS pago FROM servicios_educativos.clase_curso_pago WHERE id_clase_curso = ANY ($1) ORDER BY fecha`,
        [[una.id, otra.id]],
      );
    await migrar();
    expect(await fijo()).toEqual([{ pago: '45.00' }, { pago: '60.00' }]);
    await pago(80);
    await migrar();
    expect(await fijo()).toEqual([{ pago: '45.00' }, { pago: '60.00' }]);
    expect(await s.porPagar(s.tutorAna, hasta())).toEqual([{ minutos: 120, importe: '120.00' }]);
  });
});

describe('A la clase del curso no vino nadie', () => {
  const preparada = async (estados: string[]) => {
    const id = await s.curso({ fecha_inicio: s.dia, fecha_fin: sumarDias(s.dia, 6) });
    for (const alumno of s.alumnos.slice(0, 2)) await s.matricular(id, alumno);
    const [clase] = await s.clases(id);
    await s.las('10:05:00', clase.fecha);
    const asistencias = estados.map((estado_asistencia, i) => ({
      id_estudiante: Number(s.alumnos[i]),
      estado_asistencia,
    }));
    if (asistencias.length)
      await s.e.ok(
        'put',
        `agenda/cursos/sesiones/${clase.id}/asistencia`,
        { asistencias },
        { usuario: s.coordinacion },
      );
    return clase.id as string;
  };
  const estuvo = async (id: string, cuerpo: object = {}, usuario = s.coordinacion) =>
    s.e.llamar(
      'post',
      `agenda/cursos/sesiones/${id}/tutor-estuvo`,
      { version: (await s.ficha(id)).version, estuvo: true, ...cuerpo },
      { usuario, clave: clave() },
    );
  const hasta = () => sumarDias(s.dia, 6);
  const pendientes = async () =>
    (await s.e.ok('get', 'agenda/cursos/sin-alumnos', undefined, { usuario: s.coordinacion })).map(
      ({ id }: { id: string }) => id,
    );

  it('se le paga completa cuando coordinación confirma que el tutor estuvo, y se puede quitar', async () => {
    const id = await preparada(['Falta', 'Justificado']);
    expect(await s.porPagar(s.tutorAna, hasta())).toEqual([]);
    expect((await s.ficha(id)).acciones).toContain('TUTOR_ESTUVO');
    expect(await pendientes()).toEqual([id]);
    expect((await s.ficha(id, s.administracion)).acciones).toContain('TUTOR_ESTUVO');
    const dada = hecho(await estuvo(id, { motivo: 'Esperó toda la hora' }));
    expect(dada).toMatchObject({ estado: 'Dictada', asistencia: { vinieron: 0, no_vinieron: 2 } });
    expect(await s.porPagar(s.tutorAna, hasta())).toEqual([{ minutos: 120, importe: '90.00' }]);
    expect(await pendientes()).toEqual([]);
    expect(dada.acciones).toContain('TUTOR_NO_ESTUVO');
    hecho(await estuvo(id, { estuvo: false, motivo: 'Se anotó por error' }));
    expect(await s.porPagar(s.tutorAna, hasta())).toEqual([]);
    const [{ detalle }] = await s.e.sql(
      `SELECT detalle FROM seguridad.auditoria WHERE tabla = 'servicios_educativos.clase_curso' AND registro = $1 AND detalle ? 'tutor_estuvo' ORDER BY id_auditoria LIMIT 1`,
      [id],
    );
    expect(detalle).toEqual({ tutor_estuvo: true, motivo: 'Esperó toda la hora' });
  });

  it('ya liquidada no se quita, y el tutor no confirma la suya', async () => {
    const id = await preparada(['Falta', 'Falta']);
    expect((await estuvo(id, {}, s.ana)).status).toBe(403);
    hecho(await estuvo(id));
    const [{ fecha }] = await s.clases((await s.ficha(id)).id_curso_version);
    hecho(await s.conta('liquidaciones', { id_tutor: s.tutorAna, desde: s.dia, hasta: fecha }));
    expect(fallo(await estuvo(id, { estuvo: false, motivo: 'No llegó' }))).toEqual([409, 'SESION_LIQUIDADA']);
  });

  it('si el tutor no estuvo, se responde con motivo: sale de pendientes, no se paga y se puede corregir', async () => {
    const id = await preparada(['Falta', 'Falta']);
    expect((await s.ficha(id)).acciones).toEqual(expect.arrayContaining(['TUTOR_ESTUVO', 'TUTOR_NO_ESTUVO']));
    expect(fallo(await estuvo(id, { estuvo: false }))).toEqual([400, 'DATO_OBLIGATORIO', 'motivo']);
    const motivo = 'Avisó que estaba enfermo';
    expect((await estuvo(id, { estuvo: false, motivo }, s.ana)).status).toBe(403);
    const ficha = hecho(await estuvo(id, { estuvo: false, motivo }));
    expect(ficha.sin_tutor).toEqual({ motivo, por: expect.stringMatching(/\S/), en: expect.stringMatching(/T/) });
    expect(ficha.acciones).toContain('TUTOR_ESTUVO');
    expect(ficha.acciones).not.toContain('TUTOR_NO_ESTUVO');
    expect(await pendientes()).toEqual([]);
    expect(await s.porPagar(s.tutorAna, hasta())).toEqual([]);
    expect(fallo(await estuvo(id, { estuvo: false, motivo }))).toEqual([409, 'TRANSICION_NO_PERMITIDA']);
    const dada = hecho(await estuvo(id, { motivo: 'Sí estuvo' }));
    expect(dada).toMatchObject({ estado: 'Dictada', sin_tutor: null });
    expect(await s.porPagar(s.tutorAna, hasta())).toEqual([{ minutos: 120, importe: '90.00' }]);
  });

  it('dice qué falta si no se puede', async () => {
    const mensaje = async (id: string) => (await estuvo(id)).body.message;
    expect(await mensaje(await preparada(['Falta']))).toMatch(/Primero anota en la asistencia/);
    s.dia = sumarDias(s.dia, 7);
    expect(await mensaje(await preparada(['Falta', 'Asistió']))).toMatch(/vinieron alumnos/);
  });
});
