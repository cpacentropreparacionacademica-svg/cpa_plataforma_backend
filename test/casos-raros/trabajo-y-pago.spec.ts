import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sumarDias } from '../../src/modules/agenda/dominio/fechas';
import type { Fila } from '../etapa1/entorno';
import { fallo, hecho } from '../etapa8/calendario';
import { clasesRaras } from './clases';

jest.setTimeout(300000);
const s = clasesRaras('raros_trabajo');
const efectivo = (id: string, importe = '105.00') => ({ id, efectivo: importe });

describe('Al tutor se le paga el tiempo programado', () => {
  const liquidar = (mas: Fila = {}) =>
    s.conta('liquidaciones', { id_tutor: s.tutorAna, desde: s.dia, hasta: s.dia, ...mas });
  const dada = async (desde: string, hasta: string, cierre: string) => {
    const cita = await s.crear({ fecha: s.dia, hora_inicio: desde, hora_fin: hasta });
    await s.a(`${desde}:00`);
    await s.las(`${cierre}:00`);
    hecho(await s.cerrar(cita, [efectivo(s.alumnos[0])]));
    await s.confirmada(cita);
    return cita;
  };

  it.each([
    ['a los 14 minutos', '15:14'],
    ['unos minutos tarde', '16:37'],
    ['cinco horas tarde, por olvido', '21:30'],
  ])('cerrada %s, vale lo mismo', async (_, cierre) => {
    await dada('15:00', '16:30', cierre);
    const lista = hecho(await liquidar());
    expect(lista).toMatchObject({ total: '67.50', clases: [{ segundos: 5400, importe: '67.50' }] });
  });

  it('la que se anotó sin calendario sigue por su tiempo real, y una corta no traba la liquidación', async () => {
    await dada('17:00', '18:30', '18:30');
    const [{ id }] = await s.e.sql(
      `INSERT INTO servicios_educativos.clase_por_hora (id_aula, id_estudiante, id_tutor, id_materia_tree, motivo, hora_llegada, hora_salida, estado_operativo)
       SELECT id_aula, $1, $2, id_materia_tree, 'APOYO', $3::date + time '15:00', $3::date + time '15:20', 'CERRADA'
         FROM servicios_educativos.cita LIMIT 1 RETURNING id_clase::text AS id`,
      [s.alumnos[0], s.tutorAna, s.dia],
    );
    const lista = hecho(await liquidar({ incluir_sin_calendario: true }));
    expect(lista.clases).toMatchObject([
      { id_clase: id, segundos: 1200 },
      { segundos: 5400, importe: '67.50' },
    ]);
  });

  it('al migrar se recalculan los borradores, y lo aprobado no se mueve', async () => {
    // Como quedaban antes: por el tiempo entre iniciar y cerrar.
    const comoAntes = ({ id }: Fila, minutos: number, importe: number) =>
      s.e.sql(
        `WITH d AS (UPDATE contabilidad.pago_tutor_detalle SET segundos = ${minutos * 60}, importe = ${importe} WHERE id_pago_tutor = ${id})
         UPDATE contabilidad.pago_tutor SET subtotal = ${importe}, total = ${importe} + ajustes WHERE id_pago_tutor = ${id}`,
      );
    const leer = async ({ id }: Fila) =>
      (
        await s.e.sql(
          `SELECT estado_pago AS estado, total::text, version_registro AS version_fila FROM contabilidad.pago_tutor WHERE id_pago_tutor = $1`,
          [id],
        )
      )[0];
    await dada('15:00', '16:30', '20:00');
    const borrador = hecho(await liquidar());
    await comoAntes(borrador, 300, 225);
    s.dia = sumarDias(s.dia, 1);
    await dada('15:00', '16:30', '20:00');
    const aprobada = hecho(await liquidar());
    await comoAntes(aprobada, 300, 225);
    const { version_fila } = await leer(aprobada);
    hecho(await s.conta(`liquidaciones/${aprobada.id}/aprobar`, { version_fila }));
    s.dia = sumarDias(s.dia, 1);
    await dada('15:00', '16:30', '20:00');
    const sinSaldo = hecho(await liquidar({ ajuste: '-60', motivo_ajuste: 'Adelanto' }));
    await comoAntes(sinSaldo, 300, 225);
    await s.e.sql(`UPDATE contabilidad.pago_tutor SET ajustes = -70, total = subtotal - 70 WHERE id_pago_tutor = $1`, [
      sinSaldo.id,
    ]);

    const migracion = readFileSync(resolve(__dirname, '../../docs/db/migrations/117_clases_que_no_traban.sql'), 'utf8');
    for (const _ of [1, 2]) {
      await s.e.sql(migracion);
      expect(await leer(borrador)).toMatchObject({ estado: 'BORRADOR', total: '67.50' });
      expect(await leer(aprobada)).toMatchObject({ estado: 'APROBADO', total: '225.00' });
      expect(await leer(sinSaldo)).toMatchObject({ estado: 'ANULADO' });
      expect(await s.porPagar(s.tutorAna)).toEqual([{ minutos: 90, importe: '67.50' }]);
    }
    // Quien lleva las cuentas ve por qué se anuló, y queda una sola vez en la auditoría.
    const anulada = await s.e.ok('get', `contabilidad/liquidaciones/${sinSaldo.id}`, undefined, {
      usuario: s.contador,
    });
    expect(anulada.motivo_anulacion).toMatch(/clases suman Bs 67\.50 y, con el ajuste de Bs -70\.00, no quedaba nada/);
    expect(anulada.historial).toContainEqual(expect.objectContaining({ paso: 'ANULADA', por: null }));
    const motivos = await s.e.sql(
      `SELECT detalle ->> 'motivo' AS motivo FROM seguridad.auditoria
        WHERE tabla = 'contabilidad.pago_tutor' AND registro = $1 AND detalle ? 'motivo'`,
      [sinSaldo.id],
    );
    expect(motivos).toEqual([{ motivo: anulada.motivo_anulacion }]);
  });
});

describe('El tutor olvidó cerrar la clase anterior', () => {
  const dosSeguidas = async (desde = '16:00', hasta = '17:00') => {
    const [A, B] = s.alumnos;
    const una = await s.crear({ fecha: s.dia, hora_inicio: '15:00', hora_fin: '16:00' });
    const otra = await s.crear({ fecha: s.dia, hora_inicio: desde, hora_fin: hasta, alumnos: [B] });
    await s.a('15:00:00');
    return { A, B, una, otra };
  };

  it('el cierre propone el fin programado, y cada clase se paga por lo suyo', async () => {
    const { A, B, una, otra } = await dosSeguidas();
    await s.a('16:58:00');
    const abierta = hecho(await s.hacer(una, 'cierre', {}, s.ana));
    expect(abierta).toMatchObject({ hora_fin_real: `${s.dia}T16:00:00`, propone_fin_programado: true });
    // Abrirlo otra vez dice lo mismo.
    expect(hecho(await s.hacer(una, 'cierre', {}, s.ana))).toMatchObject({ propone_fin_programado: true });
    hecho(await s.cerrar(una, [efectivo(A, '70.00')], { id_cierre: abierta.id_cierre }));
    await s.a('16:59:00');
    expect(await s.estado(otra)).toMatchObject({ estado: 'EN_CURSO', desde: '16:00' });
    await s.las('17:00:00');
    hecho(await s.cerrar(otra, [efectivo(B, '70.00')]));
    const una_hora = { minutos: 60, importe: '45.00' };
    expect(await s.porPagar(s.tutorAna)).toEqual([una_hora, una_hora]);
  });

  it.each([
    ['sin abrir el cierre', undefined],
    ['desde el celular sin señal', '17:20'],
  ])('también %s, y la siguiente se registra aunque ya haya terminado', async (_, hora) => {
    const { A, B, una, otra } = await dosSeguidas();
    await s.a('17:30:00');
    hecho(await s.cerrar(una, [efectivo(A, '70.00')], hora ? { hora_fin_dispositivo: `${s.dia}T${hora}` } : {}));
    expect(await s.estado(una)).toMatchObject({ hasta: '16:00' });
    const reales = { hora_inicio_real: `${s.dia}T16:00`, hora_fin_real: `${s.dia}T17:00` };
    const alumnos = [{ falta: false, ...efectivo(B, '70.00') }];
    hecho(await s.hacer(otra, 'registrar-dictada', { ...reales, alumnos }));
  });

  it('sin otra clase encima vale la hora en que tocó terminar, como siempre', async () => {
    const { A, una } = await dosSeguidas('18:00', '19:00');
    await s.las('16:40:00');
    const abierta = hecho(await s.hacer(una, 'cierre', {}, s.ana));
    expect(abierta).toMatchObject({ hora_fin_real: `${s.dia}T16:40:00`, propone_fin_programado: false });
    hecho(await s.cerrar(una, [efectivo(A, '70.00')], { id_cierre: abierta.id_cierre }));
    expect(await s.porPagar(s.tutorAna)).toEqual([{ minutos: 60, importe: '45.00' }]);
  });

  it('si de verdad se alargó, lo corrige con su motivo', async () => {
    const { A, una } = await dosSeguidas();
    await s.a('16:20:00');
    const real = { hora_fin_real: `${s.dia}T16:15` };
    expect(hecho(await s.hacer(una, 'cierre', {}, s.ana)).propone_fin_programado).toBe(true);
    const sinMotivo = await s.cerrar(una, [efectivo(A, '70.00')], real);
    expect(fallo(sinMotivo)).toEqual([400, 'DATO_OBLIGATORIO', 'motivo_correccion']);
    hecho(await s.cerrar(una, [efectivo(A, '70.00')], { ...real, motivo_correccion: 'Terminamos el tema' }));
    expect(await s.estado(una)).toMatchObject({ hasta: '16:15' });
  });

  describe('Corregir una clase observada', () => {
    const observada = async () => {
      const { A, B, una, otra } = await dosSeguidas('17:30', '18:30');
      await s.las('17:20:00');
      hecho(await s.cerrar(una, [efectivo(A, '70.00')]));
      const { id, version_fila } = await s.declaracion(una.id_cita);
      hecho(await s.conta(`declaraciones/${id}/observar`, { version_fila, motivo: 'La hora no es' }));
      const corregir = (cuerpo: Fila, usuario?: number) =>
        s.hacer(una, 'corregir', { alumnos: [{ falta: false, ...efectivo(A, '70.00') }], ...cuerpo }, usuario);
      return { A, B, una, otra, corregir };
    };

    it('admite otra hora de fin, con motivo', async () => {
      const { una, corregir } = await observada();
      const real = { hora_fin_real: `${s.dia}T16:00` };
      expect(fallo(await corregir(real, s.ana))).toEqual([400, 'DATO_OBLIGATORIO', 'motivo_correccion']);
      const vista = hecho(await corregir({ ...real, motivo_correccion: 'Olvidé cerrarla' }, s.ana));
      expect(vista).toMatchObject({
        estado: 'POR_CONFIRMAR',
        hora_fin_real: `${s.dia}T16:00:00`,
        correccion_fin: { hora_anotada: `${s.dia}T17:20:00`, motivo: 'Olvidé cerrarla' },
      });
      await s.confirmada(una);
      expect(await s.porPagar(s.tutorAna)).toEqual([{ minutos: 60, importe: '45.00' }]);
    });

    it('sin otra hora, o con la misma, no cambia', async () => {
      const { una, corregir } = await observada();
      hecho(await corregir({ hora_fin_real: `${s.dia}T17:20` }));
      expect(await s.estado(una)).toMatchObject({ estado: 'POR_CONFIRMAR', hasta: '17:20' });
    });

    it('no la lleva al futuro, antes de empezar ni encima de otra clase dada', async () => {
      const { B, otra, corregir } = await observada();
      const motivo = { motivo_correccion: 'Se alargó' };
      const mal = [422, 'HORA_REAL_INVALIDA', 'hora_fin_real'];
      for (const hora of ['14:00', '17:40'])
        expect(fallo(await corregir({ hora_fin_real: `${s.dia}T${hora}`, ...motivo }))).toEqual(mal);
      await s.a('17:30:00');
      await s.las('18:30:00');
      hecho(await s.cerrar(otra, [efectivo(B, '70.00')]));
      expect(fallo(await corregir({ hora_fin_real: `${s.dia}T17:45`, ...motivo }))[1]).toBe('CHOQUE_DE_AGENDA');
    });
  });
});

describe('Coordinación cambia una clase que ya empezó', () => {
  /** El tutor la inició a mano a las 15:10 y, si se pide, ya tocó terminar. */
  const enCurso = async (conCierre: boolean) => {
    const cita = await s.crear({ fecha: s.dia });
    await s.las('15:10:00');
    hecho(await s.hacer(cita, 'iniciar', {}, s.ana));
    if (conCierre) hecho(await s.hacer(cita, 'cierre', {}, s.ana));
    await s.las('15:20:00');
    return cita;
  };

  describe.each([
    ['iniciada a mano', false],
    ['con el cierre abierto', true],
  ])('%s', (_, conCierre) => {
    it('sus acciones lo dicen; al tutor, no', async () => {
      const cita = await enCurso(conCierre);
      const suyas = ['EDITAR', 'REPROGRAMAR', 'CANCELAR', 'NADIE_VINO'];
      expect((await s.vista(cita)).acciones).toEqual(expect.arrayContaining(suyas));
      const { acciones } = await s.vista(cita, s.ana);
      expect(acciones.filter((accion: string) => suyas.includes(accion))).toEqual([]);
      expect(fallo(await s.hacer(cita, 'nadie-vino', {}, s.ana))[1]).toBe('TRANSICION_NO_PERMITIDA');
    });

    it('cambia de aula o de alumnos y se reanuda desde la hora en que empezó', async () => {
      const [A, B] = s.alumnos.slice(0, 2).sort();
      const cita = await enCurso(conCierre);
      const { numero } = await s.estado(cita);
      hecho(await s.cambiar(cita, { id_aula: s.aula2, alumnos: [A, B] }));
      await s.a('15:21:00');
      const sigue = { estado: 'EN_CURSO', desde: '15:10', numero, alumnos: [A, B] };
      expect(await s.estado(cita)).toMatchObject(sigue);
      await s.las('16:30:00');
      hecho(await s.cerrar(cita, [efectivo(A), efectivo(B)]));
      expect(await s.porPagar(s.tutorAna)).toEqual([{ minutos: 90, importe: '67.50' }]);
    });

    it('la toma otro tutor: empieza con él, y el primero no cobra', async () => {
      const cita = await enCurso(conCierre);
      const operacion = hecho(await s.cambiar(cita, { id_tutor: s.tutorBeto })).operacion.id;
      await s.a('15:21:00');
      expect(await s.estado(cita)).toMatchObject({ estado: 'EN_CURSO', tutor: s.tutorBeto, desde: '15:00' });
      expect(await s.porPagar(s.tutorAna)).toEqual([]);
      // Al deshacerlo vuelve a su tutor, desde que la había empezado.
      hecho(await s.e.llamar('post', `agenda/operaciones/${operacion}/deshacer`, {}, { usuario: s.coordinacion }));
      await s.a('15:22:00');
      expect(await s.estado(cita)).toMatchObject({ estado: 'EN_CURSO', tutor: s.tutorAna, desde: '15:10' });
    });

    it('la pasa a más tarde: espera su hora nueva', async () => {
      const cita = await enCurso(conCierre);
      hecho(await s.cambiar(cita, { hora_inicio: '17:00', hora_fin: '18:30' }));
      await s.a('15:21:00');
      expect((await s.estado(cita)).estado).toBe('PROGRAMADA');
      await s.a('17:00:10');
      expect(await s.estado(cita)).toMatchObject({ estado: 'EN_CURSO', desde: '17:00' });
    });

    it('la cancela, la reprograma o anota que nadie vino', async () => {
      const termina = async (accion: string, cuerpo: Fila, estado: string) => {
        const cita = await enCurso(conCierre);
        hecho(await s.hacer(cita, accion, cuerpo));
        await s.a('15:22:00');
        expect(await s.estado(cita)).toMatchObject({ estado, desde: null });
        s.dia = sumarDias(s.dia, 1);
      };
      await termina('cancelar', { motivo: 'NO_PUEDE_TUTOR' }, 'CANCELADA');
      const cuando = { fecha: sumarDias(s.dia, 5), hora_inicio: '15:00', hora_fin: '16:30' };
      await termina('reprogramar', { ...cuando, motivo: 'Se enfermó' }, 'REPROGRAMADA');
      await termina('nadie-vino', {}, 'NO_ASISTIO');
    });
  });

  it('el tutor la cierra en ese mismo instante: gana uno, entero', async () => {
    const cita = await enCurso(false);
    const [cierre, cambio] = await Promise.all([
      s.cerrar(cita, [efectivo(s.alumnos[0])]),
      s.cambiar(cita, { id_aula: s.aula2 }),
    ]);
    expect([cierre.status, cambio.status].sort()).toEqual([200, 409]);
    expect((await s.estado(cita)).estado).toBe(cierre.status === 200 ? 'POR_CONFIRMAR' : 'PROGRAMADA');
  });
});

describe('Cambiar los alumnos de aquí en adelante', () => {
  const lista = async (clases: Fila[]) => Promise.all(clases.map(async (clase) => (await s.estado(clase)).alumnos));

  it('entra y sale quien se dijo; lo que se cambió solo en una clase se conserva', async () => {
    const [A, B, C, D] = [...s.alumnos].sort();
    const clases = await s.serie(4, { alumnos: [A, B] });
    hecho(await s.cambiar(clases[2], { alumnos: [A, B, D] }));
    hecho(await s.cambiar(clases[3], { alumnos: [A] }));
    const cambio = { alumnos: [A, C] };
    const revisa = { id_cita: clases[1].id_cita, alcance: 'SIGUIENTES', ...cambio };
    const previa = await s.e.ok('post', 'agenda/citas/revisar', revisa, { usuario: s.coordinacion });
    expect(previa).toMatchObject({ total_clases: 3, choques: [] });
    hecho(await s.cambiar(clases[1], cambio, { alcance: 'SIGUIENTES' }));
    expect(await lista(clases)).toEqual([
      [A, B],
      [A, C],
      [A, C, D],
      [A, C],
    ]);
  });

  it('si una se quedaría sin nadie, lo dice con su fecha y no cambia ninguna', async () => {
    const [A, B] = [...s.alumnos].sort();
    const clases = await s.serie(3, { alumnos: [A, B] });
    hecho(await s.cambiar(clases[2], { alumnos: [B] }));
    const cambio = { alumnos: [A] };
    const no = await s.cambiar(clases[0], cambio, { alcance: 'TODAS' });
    expect(fallo(no)).toEqual([422, 'REGLA_NO_CUMPLIDA', 'saltar']);
    expect(no.body.message).toContain(clases[2].fecha.split('-').reverse().join('/'));
    const revisa = { id_cita: clases[0].id_cita, alcance: 'TODAS', ...cambio };
    const previa = await s.e.llamar('post', 'agenda/citas/revisar', revisa, { usuario: s.coordinacion });
    expect(previa.body.message).toBe(no.body.message);
    expect(await lista(clases)).toEqual([[A, B], [A, B], [B]]);
    hecho(await s.cambiar(clases[0], cambio, { alcance: 'TODAS', saltar: [clases[2].fecha] }));
    expect(await lista(clases)).toEqual([[A], [A], [B]]);
  });
});
