import { sumarDias } from '../../src/modules/agenda/dominio/fechas';
import type { Fila } from '../etapa1/entorno';
import { hecho } from '../etapa8/calendario';
import { clasesRaras } from './clases';

jest.setTimeout(300000);
const s = clasesRaras('raros_precio');

describe('Mover una clase conserva el precio acordado', () => {
  let nueva: string;
  /** Desde el día siguiente todo cuesta 100 la hora, y no 70. */
  const sube = async () => {
    [{ id: nueva }] = await s.e.sql(
      `INSERT INTO servicios_educativos.tarifa_clase (precio_hora, vigente_desde) VALUES (100, $1) RETURNING id_tarifa_clase::text AS id`,
      [sumarDias(s.dia, 1)],
    );
  };
  afterEach(() =>
    s.e.sql(`UPDATE servicios_educativos.tarifa_clase SET estado_registro = 'Inactivo' WHERE id_tarifa_clase = $1`, [
      nueva,
    ]),
  );
  const precios = ({ id_cita }: Fila) =>
    s.e.sql(
      `SELECT precio::text, precio_si_falta::text AS falta FROM servicios_educativos.cita_estudiante WHERE id_cita = $1`,
      [id_cita],
    );
  const acordado = [{ precio: '105.00', falta: '52.50' }];
  const martes = () => ({ fecha: sumarDias(s.dia, 1), hora_inicio: '17:00', hora_fin: '18:30' });

  it('a otro día y otra hora, aunque allí la tarifa sea otra', async () => {
    const cita = await s.crear({ fecha: s.dia });
    await sube();
    const previa = { id_cita: cita.id_cita, ...martes() };
    const vista = await s.e.ok('post', 'agenda/citas/revisar', previa, { usuario: s.coordinacion });
    expect(vista.alumnos).toMatchObject([{ precio: '105.00', precio_si_falta: '52.50' }]);
    hecho(await s.cambiar(cita, martes()));
    expect(await precios(cita)).toEqual(acordado);
  });

  it('toda la serie que se corre de día', async () => {
    const clases = await s.serie(3);
    await sube();
    hecho(await s.cambiar(clases[0], martes(), { alcance: 'TODAS' }));
    for (const clase of clases) expect(await precios(clase)).toEqual(acordado);
  });

  it('al reprogramarla también; con otra duración u otro tutor se calcula de nuevo', async () => {
    const cita = async (cambios: Fila) => {
      const original = await s.crear({ fecha: s.dia });
      const datos = { ...martes(), ...cambios, motivo: 'Viaja' };
      const { citas } = hecho(await s.hacer(original, 'reprogramar', datos));
      const otra = citas.find(({ id_cita }: Fila) => id_cita !== original.id_cita);
      const [suyo] = await precios(otra);
      hecho(await s.hacer(otra, 'cancelar', { motivo: 'NO_PUEDE_TUTOR' }));
      return suyo.precio;
    };
    await sube();
    expect(await cita({})).toBe('105.00');
    expect(await cita({ hora_fin: '19:00' })).toBe('200.00');
    expect(await cita({ id_tutor: s.tutorBeto })).toBe('150.00');
  });

  it.each([
    ['la duración', () => ({ hora_fin: '19:00' }), '200.00'],
    ['el tutor', () => ({ id_tutor: s.tutorBeto }), '150.00'],
  ])('cambiar %s vuelve a calcular, como siempre', async (_, cambio, precio) => {
    const cita = await s.crear({ fecha: s.dia });
    await sube();
    hecho(await s.cambiar(cita, { ...martes(), ...cambio() }));
    expect((await precios(cita))[0].precio).toBe(precio);
  });
});
