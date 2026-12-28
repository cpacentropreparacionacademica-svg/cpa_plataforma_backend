import { sumarDias } from '../../src/modules/agenda/dominio/fechas';
import { crearEstudiante } from '../etapa1/datos';
import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { error } from '../etapa4/cobros';
import { fallo, hecho } from '../etapa8/calendario';
import { clasesRaras } from './clases';

jest.setTimeout(300000);
const s = clasesRaras('raros_a_medias');
afterEach(() => s.cuadra());

const alumno = async () => String(await crearEstudiante(s.e));
const horario = [{ dia: 'lunes', desde: '08:00', hasta: '10:00' }];
/** Cuatro lunes, Bs 400. */
const curso = (mas: Fila = {}) => s.curso({ horario, fecha_inicio: s.dia, fecha_fin: sumarDias(s.dia, 27), ...mas });
const semana = (n: number) => sumarDias(s.dia, 7 * n);
const opciones = (idCurso: string, id: string) =>
  s.e.ok('get', `registros/matricula/opciones?id_estudiante=${id}&id_curso_version=${idCurso}`, undefined, {
    usuario: s.coordinacion,
  });
const matricular = (idCurso: string, id: string, cobro: Fila) =>
  s.reg('matricula', { id_curso_version: idCurso, id_estudiante: id, cobro });
const confirmar = async (id: string) => expect(error(await s.confirmar(await s.dc(id)))).toEqual([200, undefined]);

describe('Entrar a un curso empezado', () => {
  it('propone lo que le toca, y sin aceptarlo se cobra entero como siempre', async () => {
    const id = await curso();
    expect((await opciones(id, await alumno())).proporcional).toBeNull();
    await s.las('12:00:00');
    const nuevo = await alumno();
    const propuesta = { clases: 3, de: 4, precio_del_curso: '400.00', propuesto: '300.00' };
    expect((await opciones(id, nuevo)).proporcional).toEqual(propuesta);
    const { id_inscripcion } = await s.matricular(id, nuevo, { proporcional: true, efectivo: '300' });
    expect(await s.ver(id_inscripcion)).toMatchObject({
      ...{ precio: '300.00', total_acordado: '300.00', rebaja: null, por_autorizar: '0.00' },
      ...{ proporcional_clases: 3, proporcional_de: 4, cobro: { efectivo: '300.00', debe: '0.00' } },
    });
    await confirmar(id_inscripcion);
    const entero = await s.matricular(id, await alumno());
    expect(await s.ver(entero.id_inscripcion)).toMatchObject({ precio: '400.00', proporcional_clases: null });
  });

  it('cobrar más vale hasta el precio del curso; menos es una rebaja, con su autorización', async () => {
    const id = await curso();
    await s.las('12:00:00');
    const mas = await s.matricular(id, await alumno(), { proporcional: true, total_acordado: '350', efectivo: '350' });
    expect(await s.ver(mas.id_inscripcion)).toMatchObject({ precio: '350.00', rebaja: null });
    const pasado = await matricular(id, await alumno(), { proporcional: true, total_acordado: '401', efectivo: '401' });
    expect(fallo(pasado)).toEqual([422, 'ACORDADO_MAYOR_AL_PRECIO', 'cobro.total_acordado']);
    const sin = await matricular(id, await alumno(), { proporcional: true, total_acordado: '150', efectivo: '150' });
    expect(fallo(sin)[0]).toBe(400);
    const porque = { motivo_rebaja: 'OTRO', detalle_rebaja: 'Lo pidió dirección' };
    const menos = await s.matricular(id, await alumno(), {
      ...{ proporcional: true, total_acordado: '150', efectivo: '150', ...porque },
    });
    const vista = await s.ver(menos.id_inscripcion);
    expect(vista).toMatchObject({ precio: '300.00', total_acordado: '150.00', rebaja: '150.00' });
    expect(Number(vista.por_autorizar)).toBeGreaterThan(0);
  });
});

describe('Curso cancelado a la mitad', () => {
  /** Pagó los 400 y el curso se cortó después de la segunda clase. */
  const cortado = async (id: string) => {
    await s.las('12:00:00', semana(1));
    const [, , tercera] = await s.clases(id);
    return hecho(await s.cancelar(tercera.id, { alcance: 'SIGUIENTES' }));
  };

  it('dice a quién resolver; se corrige el cobro y lo que sobra queda a su favor', async () => {
    const id = await curso();
    const [paga, debe, tarde] = [await alumno(), await alumno(), await alumno()];
    const pagado = (await s.matricular(id, paga)).id_inscripcion;
    const debiendo = (await s.matricular(id, debe, { efectivo: '100', debe: '300' })).id_inscripcion;
    await confirmar(pagado);
    await s.las('12:00:00', semana(0));
    await s.las('07:00:00', semana(1));
    const nuevo = (await s.matricular(id, tarde, { proporcional: true, efectivo: '300' })).id_inscripcion;
    const { matriculas_por_resolver: lista } = await cortado(id);
    const de = (inscripcion: string) => lista.find(({ id_inscripcion }: Fila) => id_inscripcion === inscripcion);
    expect(lista).toHaveLength(3);
    expect(de(pagado)).toMatchObject({ pagado: '400.00', debe: '0.00', clases: 2, de: 4, corresponde: '200.00' });
    expect(de(debiendo)).toMatchObject({ pagado: '100.00', debe: '300.00', corresponde: '200.00' });
    expect(de(nuevo)).toMatchObject({ pagado: '300.00', debe: '0.00', clases: 1, de: 4, corresponde: '100.00' });

    // Contabilidad lo devuelve y lo observa, y coordinación lo corrige.
    const dc = await s.dc(pagado);
    const devuelta = await s.conta(`declaraciones/${dc.id}/devolver`, {
      motivo: 'El curso se canceló',
    });
    expect(error(devuelta)).toEqual([200, undefined]);
    const { version_fila } = await s.dc(pagado);
    expect((await s.conta(`declaraciones/${dc.id}/observar`, { version_fila, motivo: 'Corregir' })).status).toBe(200);
    const vista = await s.ver(pagado);
    expect(vista.proporcional).toMatchObject({ clases: 2, de: 4, propuesto: '200.00' });
    const cobro = { proporcional: true, efectivo: '400', queda_a_favor: '200' };
    const corregida = await s.reg(`matriculas/${pagado}/corregir-cobro`, {
      version_fila: vista.cobro.version_fila,
      cobro,
    });
    expect(error(corregida)).toEqual([200, undefined]);
    await confirmar(pagado);
    expect((await opciones(id, paga)).saldo_a_favor).toBe('200.00');
  });

  it('una clase suelta cancelada no es un curso cancelado, y uno gratuito no tiene nada que resolver', async () => {
    const id = await curso();
    await s.matricular(id, await alumno());
    const [primera] = await s.clases(id);
    expect(hecho(await s.cancelar(primera.id)).matriculas_por_resolver).toEqual([]);
    const gratis = await curso({ precio: '0', horario: [{ dia: 'lunes', desde: '14:00', hasta: '16:00' }] });
    await s.matricular(gratis, await alumno(), {});
    const [una] = await s.clases(gratis);
    expect(hecho(await s.cancelar(una.id, { alcance: 'SIGUIENTES' })).matriculas_por_resolver).toEqual([]);
  });

  it('un paro que se lleva todas las clases también lo dice', async () => {
    const id = await curso({ fecha_fin: sumarDias(s.dia, 6) });
    const { id_inscripcion } = await s.matricular(id, await alumno());
    const coordina = () => ({ usuario: s.coordinacion, clave: clave() });
    const dias = { desde: s.dia, hasta: s.dia };
    const { revision } = await s.e.ok('post', 'agenda/suspensiones/revisar', dias, coordina());
    const cuerpo = { ...dias, detalle: 'Paro cívico', revision };
    const r = hecho(await s.e.llamar('post', 'agenda/suspensiones', cuerpo, coordina()));
    expect(r.matriculas_por_resolver).toEqual([
      expect.objectContaining({
        id_inscripcion,
        pagado: '400.00',
        debe: '0.00',
        clases: 0,
        de: 1,
        corresponde: '0.00',
      }),
    ]);
  });
});

describe('Lo que confundía', () => {
  it('avisa si el alumno ya tiene otra clase a esa hora, y matricula igual', async () => {
    const id = await curso();
    const quien = s.alumnos[0];
    await s.crear({ fecha: s.dia, hora_inicio: '09:00', hora_fin: '10:30', alumnos: [quien], id_tutor: s.tutorBeto });
    const avisos = [expect.stringMatching(/ya tiene otra clase a esa hora: .+, de 09:00 a 10:30\.$/)];
    expect((await opciones(id, quien)).avisos).toEqual(avisos);
    expect((await s.matricular(id, quien)).avisos).toEqual(avisos);
    expect((await s.matricular(id, await alumno())).avisos).toEqual([]);
  });

  it('no figura «sin marcar» en las clases de antes de su ingreso', async () => {
    const id = await curso();
    await s.matricular(id, await alumno());
    await s.las('12:00:00', semana(1));
    await s.matricular(id, await alumno());
    const [primera, segunda] = await s.clases(id);
    expect((await s.ficha(primera.id)).asistencia.sin_marcar).toBe(1);
    expect((await s.ficha(segunda.id)).asistencia.sin_marcar).toBe(2);
  });

  it('el rechazo de una clase ya empezada dice dónde se corrige', async () => {
    const id = await curso();
    const [primera] = await s.clases(id);
    await s.las('10:30:00');
    const no = await s.mover(primera.id, { alcance: 'ESTA', cambios: { hora_inicio: '09:00', hora_fin: '11:00' } });
    expect(no.status).toBe(409);
    expect(no.body.message).toContain('pantalla «Clases»');
  });
});

describe('Cambiar de grupo', () => {
  const grupo = async (de: string, mas: Fila = {}) => {
    const [{ id_producto_educativo: producto }] = await s.e.sql(
      `SELECT id_producto_educativo::text FROM servicios_educativos.curso_version WHERE id_curso_version = $1`,
      [de],
    );
    const horas = [{ dia: 'lunes', desde: '14:00', hasta: '16:00' }];
    return curso({ curso: undefined, id_producto_educativo: producto, horario: horas, ...mas });
  };
  const cambiar = (id: string, destino: string, mas: Fila = {}) =>
    s.reg(`matriculas/${id}/cambiar-grupo`, { id_curso_version: destino, motivo: 'Le queda mejor', ...mas });

  it('conserva la matrícula y su cobro, y sale del otro grupo', async () => {
    const de = await curso();
    const a = await grupo(de);
    const quien = await alumno();
    const { id_inscripcion: id, numero_declaracion } = await s.matricular(de, quien);
    await confirmar(id);
    expect((await s.ver(id)).acciones).toContain('CAMBIAR_DE_GRUPO');
    expect(fallo(await cambiar(id, de))).toEqual([422, 'REGLA_NO_CUMPLIDA', 'id_curso_version']);
    await s.las('12:00:00', semana(1));
    const r = await cambiar(id, a);
    expect([r.status, r.body.data?.id_inscripcion]).toEqual([200, id]);
    expect(await s.ver(id)).toMatchObject({ estado_cobro: 'CONFIRMADA', cobro: { numero: numero_declaracion } });
    const [viejas, nuevas] = [await s.clases(de), await s.clases(a)];
    expect((await s.ficha(viejas[2].id)).asistencia.sin_marcar).toBe(0);
    expect((await s.ficha(nuevas[0].id)).asistencia.sin_marcar).toBe(0);
    expect((await s.ficha(nuevas[2].id)).asistencia.sin_marcar).toBe(1);
    // La deuda y el cobro se siguen viendo; y puede volver a su grupo de antes.
    expect(await s.debe(quien)).toBe('0.00');
    expect((await cambiar(id, de)).status).toBe(200);
  });

  it('no pasa a otro curso, a otro precio, a uno lleno ni donde ya estuvo', async () => {
    const de = await curso({ curso: { nombre: `Cupo ${clave()}`, cupo: 1 } });
    const { id_inscripcion: id } = await s.matricular(de, await alumno());
    expect(
      fallo(await cambiar(id, await curso({ horario: [{ dia: 'jueves', desde: '08:00', hasta: '10:00' }] }))),
    ).toEqual([422, 'OTRO_CURSO_O_PRECIO', 'id_curso_version']);
    const lleno = await grupo(de);
    await s.matricular(lleno, await alumno());
    expect(fallo(await cambiar(id, lleno))).toEqual([409, 'SIN_CUPO', 'id_curso_version']);
    const caro = await grupo(de, { precio: '500', horario: [{ dia: 'martes', desde: '14:00', hasta: '16:00' }] });
    expect(fallo(await cambiar(id, caro))[1]).toBe('OTRO_CURSO_O_PRECIO');
    // Editando sus datos sigue sin poderse.
    await expect(
      s.e.sql(`UPDATE servicios_educativos.inscripcion_curso SET id_curso_version = $2 WHERE id_inscripcion = $1`, [
        id,
        caro,
      ]),
    ).rejects.toThrow(/tiene el cobro/);
  });

  it('quien ya asistió en el otro grupo no se puede anular', async () => {
    const de = await curso();
    const a = await grupo(de);
    const quien = await alumno();
    const { id_inscripcion: id } = await s.matricular(de, quien);
    const [primera] = await s.clases(de);
    await s.las('10:05:00');
    await s.e.ok(
      'put',
      `agenda/cursos/sesiones/${primera.id}/asistencia`,
      { asistencias: [{ id_estudiante: Number(quien), estado_asistencia: 'Asistió' }] },
      { usuario: s.coordinacion },
    );
    expect((await cambiar(id, a)).status).toBe(200);
    expect((await s.ver(id)).acciones).not.toContain('ANULAR');
    expect(error(await s.reg(`matriculas/${id}/anular`, { motivo: 'Error' }))).toEqual([409, 'ALUMNO_YA_ASISTIO']);
  });
});
