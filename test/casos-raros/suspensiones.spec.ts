import { DataSource } from 'typeorm';
import { sumarDias } from '../../src/modules/agenda/dominio/fechas';
import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { fallo, hecho } from '../etapa8/calendario';
import { clasesRaras } from './clases';

jest.setTimeout(300000);
const s = clasesRaras('raros_suspension');

const coordina = () => ({ usuario: s.coordinacion, clave: clave() });
const revisar = (desde = s.dia, hasta = desde) =>
  s.e.ok('post', 'agenda/suspensiones/revisar', { desde, hasta }, { usuario: s.coordinacion });
const suspender = async (mas: Fila = {}, desde = s.dia, hasta = desde) => {
  const { revision } = await revisar(desde, hasta);
  const cuerpo = { desde, hasta, detalle: 'Paro cívico', revision, ...mas };
  return s.e.llamar('post', 'agenda/suspensiones', cuerpo, coordina());
};
const deshacer = ({ operacion }: Fila) =>
  s.e.llamar('post', `agenda/operaciones/${operacion.id}/deshacer`, undefined, coordina());
const ids = (lista: Fila[]) => lista.map(({ id }) => id);
const horario = [{ dia: 'lunes', desde: '08:00', hasta: '10:00' }];
const curso = (semanas = 3) => s.curso({ horario, fecha_inicio: s.dia, fecha_fin: sumarDias(s.dia, 7 * semanas - 1) });

describe('Paro o feriado', () => {
  it('muestra las clases y sesiones del día, las cancela sin cargo y se deshace entero', async () => {
    const [cita] = await s.serie(2);
    const id = await curso();
    await s.matricular(id, s.alumnos[1]);
    const [sesion] = await s.clases(id);
    const regla = await s.regla(id);
    const antes = await s.clases(id);

    const hay = await revisar();
    expect(hay.citas).toEqual([
      expect.objectContaining({ id: cita.id_cita, fecha: s.dia, hora_inicio: '15:00', hora_fin: '16:30', alumnos: 1 }),
    ]);
    expect(hay.sesiones).toEqual([expect.objectContaining({ id: sesion.id, fecha: s.dia, alumnos: 1 })]);

    // Faltando menos de lo que se pide para avisar: igual es sin cargo.
    await s.las('14:00:00');
    const r = hecho(await suspender());
    expect(r.canceladas).toEqual({ citas: 1, sesiones: 1 });
    expect(await s.vista(cita)).toMatchObject({ estado: 'CANCELADA', pago_tutor_cargo: null });
    expect((await s.clases(id)).map(({ estado }) => estado)).toEqual(['Cancelada', 'Programada', 'Programada']);
    expect((await s.regla(id)).sin_clases).toEqual([s.dia]);
    await s.estable(id);
    expect(await s.porPagar(s.tutorAna)).toEqual([]);

    hecho(await deshacer(r));
    expect((await s.vista(cita)).estado).toBe('PROGRAMADA');
    const sinVersion = (clases: Fila[]) => clases.map(({ version: _version, ...resto }) => resto);
    expect(sinVersion(await s.clases(id))).toEqual(sinVersion(antes));
    expect(await s.regla(id)).toEqual(regla);
    expect(fallo(await deshacer(r))).toEqual([409, 'NO_SE_PUEDE_DESHACER']);
  });

  it('un rango con algunas saltadas; el curso con cantidad fija descuenta las que no dio', async () => {
    const citas = await s.serie(3);
    const id = await s.curso({
      ...{ horario, fecha_inicio: s.dia, fecha_fin: undefined },
      repeticion: { cada_semanas: 1, termina: { tras: 4 } },
    });
    const sesiones = await s.clases(id);
    const hasta = sumarDias(s.dia, 14);
    const hay = await revisar(s.dia, hasta);
    expect([hay.citas.length, hay.sesiones.length]).toEqual([3, 3]);
    const saltar = { saltar_citas: [citas[1].id_cita], saltar_sesiones: [sesiones[2].id] };
    const r = hecho(await suspender(saltar, s.dia, hasta));
    expect(r.canceladas).toEqual({ citas: 2, sesiones: 2 });
    expect(ids((await revisar(s.dia, hasta)).citas)).toEqual([citas[1].id_cita]);
    expect((await s.regla(id)).repeticion.termina).toEqual({ tras: 2 });
    await s.estable(id);
    hecho(await deshacer(r));
    expect((await s.regla(id)).repeticion.termina).toEqual({ tras: 4 });
    expect(await s.fechas(id)).toHaveLength(4);
  });

  it('la que inició el reloj entra; la que ya se está dando, no', async () => {
    const mia = await s.crear({ fecha: s.dia });
    await s.a('15:01:00');
    expect(ids((await revisar()).citas)).toEqual([mia.id_cita]);
    const r = hecho(await suspender());
    expect((await s.vista(mia)).estado).toBe('CANCELADA');
    hecho(await deshacer(r));
    hecho(await s.hacer(mia, 'iniciar', {}, s.ana));
    expect((await revisar()).citas).toEqual([]);
    expect(fallo(await suspender())).toEqual([422, 'REGLA_NO_CUMPLIDA', 'saltar_citas']);
  });

  it('si la lista cambió, la devuelve otra vez y no cancela nada', async () => {
    const { revision } = await revisar();
    const nueva = await s.crear({ fecha: s.dia });
    const r = await suspender({ revision });
    expect(fallo(r)).toEqual([409, 'LISTA_CAMBIO']);
    expect(ids(r.body.error.citas)).toEqual([nueva.id_cita]);
    expect((await s.vista(nueva)).estado).toBe('PROGRAMADA');
  });

  it('no se deshace si el curso cambió después o su hora se ocupó', async () => {
    const id = await curso();
    const [, segunda] = await s.clases(id);
    const r = hecho(await suspender());
    hecho(await s.cancelar(segunda.id));
    expect(fallo(await deshacer(r))).toEqual([409, 'NO_SE_PUEDE_DESHACER']);

    const dia = sumarDias(s.dia, 14);
    const [tercera] = (await s.clases(id)).filter(({ fecha }) => fecha === dia);
    const otra = hecho(await suspender({}, dia));
    await s.crear({ fecha: dia, hora_inicio: tercera.desde, hora_fin: '10:30' });
    expect(fallo(await deshacer(otra))).toEqual([409, 'NO_SE_PUEDE_DESHACER']);
  });

  it('dos paros sobre el mismo curso se deshacen, el último primero', async () => {
    const id = await curso(4);
    const [antes, regla] = [await s.clases(id), await s.regla(id)];
    const dias = [0, 7, 14].map((dia) => sumarDias(s.dia, dia));
    const paros: Fila[] = [];
    for (const dia of dias) paros.push(hecho(await suspender({}, dia)));
    // En desorden, no: el curso no está como lo dejó el primero.
    expect(fallo(await deshacer(paros[0]))).toEqual([409, 'NO_SE_PUEDE_DESHACER']);
    for (const paro of [...paros].reverse()) hecho(await deshacer(paro));
    const estados = (clases: Fila[]) => clases.map(({ fecha, estado }) => [fecha, estado]);
    expect(estados(await s.clases(id))).toEqual(estados(antes));
    expect((await s.regla(id)).sin_clases).toEqual(regla.sin_clases);
    await s.estable(id);
  });

  it('si entre los dos alguien cambió el curso, el primero ya no se deshace', async () => {
    const id = await curso(4);
    const primero = hecho(await suspender());
    const segundo = hecho(await suspender({}, sumarDias(s.dia, 7)));
    hecho(await deshacer(segundo));
    const [, , tercera] = await s.clases(id);
    hecho(await s.cancelar(tercera.id));
    expect(fallo(await deshacer(primero))).toEqual([409, 'NO_SE_PUEDE_DESHACER']);
  });

  it('espera a quien está cambiando el curso, y deshacer no le pisa el cambio', async () => {
    const id = await curso(4);
    const primero = hecho(await suspender());
    const otra = s.e.app.get(DataSource).createQueryRunner();
    await otra.startTransaction();
    const fin = sumarDias(s.dia, 26);
    await otra.query(`UPDATE servicios_educativos.curso_version SET fecha_fin = $2 WHERE id_curso_version = $1`, [
      id,
      fin,
    ]);
    const enCamino = suspender({}, sumarDias(s.dia, 7));
    await new Promise((listo) => setTimeout(listo, 1500));
    await otra.commitTransaction();
    await otra.release();
    hecho(await deshacer(hecho(await enCamino)));
    const [queda] = await s.e.sql(
      `SELECT fecha_fin::text AS fin FROM servicios_educativos.curso_version WHERE id_curso_version = $1`,
      [id],
    );
    expect(queda).toEqual({ fin });
    expect(fallo(await deshacer(primero))).toEqual([409, 'NO_SE_PUEDE_DESHACER']);
  });

  it('dos veces el mismo pedido cancela una sola vez; dos personas a la vez, una', async () => {
    await s.crear({ fecha: s.dia });
    const { revision } = await revisar();
    const cuerpo = { desde: s.dia, hasta: s.dia, detalle: 'Paro cívico', revision };
    const [a, b] = await Promise.all([1, 2].map(() => s.e.llamar('post', 'agenda/suspensiones', cuerpo, coordina())));
    expect([a.status, b.status].sort()).toEqual([200, 409]);
  });

  it('pide motivo, fechas reales, un máximo de días y permiso', async () => {
    const pedir = async (cuerpo: Fila, usuario = s.coordinacion) =>
      fallo(await s.e.llamar('post', 'agenda/suspensiones/revisar', cuerpo, { usuario }));
    expect(await pedir({ desde: '2027-02-30', hasta: '2027-03-01' })).toEqual([422, 'FECHA_INVALIDA', 'desde']);
    expect(await pedir({ desde: s.dia, hasta: sumarDias(s.dia, -1) })).toEqual([422, 'REGLA_NO_CUMPLIDA', 'hasta']);
    expect(await pedir({ desde: s.dia, hasta: sumarDias(s.dia, 31) })).toEqual([422, 'REGLA_NO_CUMPLIDA', 'hasta']);
    expect((await pedir({ desde: s.dia, hasta: s.dia }, s.ana))[0]).toBe(403);
    expect(fallo(await suspender({ detalle: '' }))).toEqual([400, 'DATO_OBLIGATORIO', 'detalle']);
  });
});

it('al crear un feriado o un bloqueo se dice qué clases caen ahí', async () => {
  const cita = await s.crear({ fecha: s.dia });
  const id = await curso(1);
  const [sesion] = await s.clases(id);
  const feriado = await s.e.ok(
    ...(['post', 'agenda/feriados', { fecha: s.dia, nombre: 'Feriado de prueba' }] as const),
    { usuario: s.administracion },
  );
  expect([ids(feriado.clases.citas), ids(feriado.clases.sesiones)]).toEqual([[cita.id_cita], [sesion.id]]);
  const bloquear = (desde: string, hasta: string, id_recurso = s.tutorAna) =>
    s.e.ok(
      'post',
      'agenda/bloqueos',
      { tipo: 'TUTOR', id_recurso, desde: `${s.dia}T${desde}`, hasta: `${s.dia}T${hasta}`, motivo: 'Médico' },
      { usuario: s.coordinacion },
    );
  const uno = await bloquear('14:00', '15:30');
  expect(ids(uno.clases.citas)).toEqual([cita.id_cita]);
  expect(uno.clases_afectadas).toBe(1);
  expect((await bloquear('14:00', '15:30', s.tutorBeto)).clases).toEqual({ citas: [], sesiones: [] });
});
