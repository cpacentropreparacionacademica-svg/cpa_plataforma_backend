import { sumarDias } from '../../src/modules/agenda/dominio/fechas';
import type { Fila } from '../etapa1/entorno';
import { fallo, hecho } from '../etapa8/calendario';
import { clasesRaras } from './clases';

jest.setTimeout(300000);
const s = clasesRaras('raros_baja');

type Metodo = 'patch' | 'put';
const editar = (metodo: Metodo, ruta: string, datos: Fila) =>
  s.e.llamar(metodo, `personas/${ruta}`, datos, { usuario: s.administracion });
const activo = async (tabla: string, llave: string, id: string) =>
  (await s.e.sql(`SELECT estado_registro AS a FROM persona.${tabla} WHERE ${llave} = $1`, [id]))[0].a;
const avisos = () =>
  s.e.sql(
    `SELECT id_persona::text AS quien, texto, enlace FROM servicios_educativos.aviso WHERE tipo = 'BAJA_CON_CLASES' ORDER BY id_aviso`,
  );
const fecha = (dia: string) => dia.split('-').reverse().join('/');
beforeEach(async () => {
  await s.e.sql(`DELETE FROM servicios_educativos.aviso`);
});
afterEach(async () => {
  await s.e.sql(`UPDATE persona.persona_tutor SET estado_registro = true`);
  await s.e.sql(`UPDATE persona.persona_estudiante SET estado_registro = true`);
  await s.e.sql(`UPDATE persona.persona SET estado_registro = 'Activo'`);
});

describe.each<Metodo>(['patch', 'put'])('Dar de baja con %s', (metodo) => {
  it('a un tutor con clases por dar: dice cuántas y desde cuándo, y confirmado avisa a coordinación', async () => {
    await s.serie(2, { id_tutor: s.tutorBeto });
    const horario = [{ dia: 'lunes', desde: '08:30', hasta: '10:00' }];
    await s.curso({ horario, id_tutor: s.tutorBeto, fecha_inicio: s.dia, fecha_fin: sumarDias(s.dia, 6) });
    const baja = (mas: Fila = {}) =>
      editar(metodo, `tutor/${s.tutorBeto}`, { estado_registro: false, pago_por_hora: '45.00', ...mas });

    for (const mas of [{}, { confirma_con_clases: false }]) {
      const no = await baja(mas);
      expect(fallo(no)).toEqual([409, 'CON_CLASES_POR_DAR', 'estado_registro']);
      expect(no.body.error).toMatchObject({ clases: 3, desde: `${s.dia}T08:30`, de: 'TUTOR' });
      expect(no.body.message).toContain(`todavía tiene 3 clases por dar, desde el ${fecha(s.dia)}`);
    }
    expect(await activo('persona_tutor', 'id_tutor', s.tutorBeto)).toBe(true);
    expect(await avisos()).toEqual([]);

    hecho(await baja({ confirma_con_clases: true }));
    expect(await activo('persona_tutor', 'id_tutor', s.tutorBeto)).toBe(false);
    const enviados = await avisos();
    expect(enviados).toContainEqual({
      quien: String(s.coordinacion),
      texto: expect.stringContaining(`tiene 3 clases por dar, desde el ${fecha(s.dia)} a las 08:30`),
      enlace: `/calendario?fecha=${s.dia}`,
    });
    // Ni a quien lo hizo ni a quien no coordina.
    const quienes = enviados.map(({ quien }) => quien);
    for (const otro of [s.administracion, s.ana, s.beto, s.contador]) expect(quienes).not.toContain(String(otro));
    // Ya está de baja: volver a guardarlo no pregunta.
    hecho(await baja());
  });

  it('a un alumno: cuentan sus clases particulares y las de sus cursos', async () => {
    const [, alumno] = s.alumnos;
    await s.crear({ fecha: s.dia, alumnos: [alumno] });
    const horario = [{ dia: 'martes', desde: '08:00', hasta: '10:00' }];
    const curso = await s.curso({ horario, fecha_inicio: s.dia, fecha_fin: sumarDias(s.dia, 13) });
    await s.matricular(curso, alumno);
    const no = await editar(metodo, `estudiante/${alumno}`, { estado_registro: false });
    expect(fallo(no)).toEqual([409, 'CON_CLASES_POR_DAR', 'estado_registro']);
    expect(no.body.error).toMatchObject({ clases: 3, desde: `${s.dia}T15:00`, de: 'ALUMNO' });
    hecho(await editar(metodo, `estudiante/${alumno}`, { estado_registro: false, confirma_con_clases: true }));
    expect(await activo('persona_estudiante', 'id_persona', alumno)).toBe(false);
    // El aviso no nombra al alumno.
    expect((await avisos())[0].texto).toMatch(/^Un alumno quedó de baja y tiene 3 clases por dar/);
  });

  it('sin clases por dar, o cambiando otro dato, no pregunta', async () => {
    const cita = await s.crear({ fecha: s.dia, id_tutor: s.tutorBeto });
    hecho(await editar(metodo, `tutor/${s.tutorBeto}`, { nivel_experiencia: 'SENIOR' }));
    hecho(await s.hacer(cita, 'cancelar', { motivo: 'ERROR_AGENDA' }));
    hecho(await editar(metodo, `tutor/${s.tutorBeto}`, { estado_registro: false }));
    expect(await avisos()).toEqual([]);
  });

  it('en lote y dando de baja a la persona entera, igual', async () => {
    await s.crear({ fecha: s.dia, id_tutor: s.tutorBeto });
    const lote = (confirma: Fila) =>
      editar(metodo, 'tutor/batch', {
        items: [
          { id_tutor: s.tutorAna, nivel_experiencia: 'SENIOR' },
          { id_tutor: s.tutorBeto, estado_registro: false, ...confirma },
        ],
      });
    expect(fallo(await lote({}))[1]).toBe('CON_CLASES_POR_DAR');
    const persona = `persona/${s.beto}`;
    expect(fallo(await editar(metodo, persona, { estado_registro: 'Inactivo' }))[1]).toBe('CON_CLASES_POR_DAR');
    hecho(await lote({ confirma_con_clases: true }));
    expect(await activo('persona_tutor', 'id_tutor', s.tutorBeto)).toBe(false);
  });
});
