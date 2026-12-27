import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { Avisos, crearAvisos } from './escenario';

/** Una clase que inició el reloj, y lo que coordinación hace con ella. Cada prueba, en su propio día. */
export function claseQueInicioSola(nombre: string) {
  const s = {} as Avisos;
  const f = { dia: '' };
  let numero = 0;
  beforeAll(async () => {
    Object.assign(s, await crearAvisos(nombre));
  });
  afterAll(() => s.e?.cerrar());
  beforeEach(async () => {
    f.dia = new Date(Date.UTC(2027, 2, 1 + 3 * numero++)).toISOString().slice(0, 10);
    await s.limpiar();
    await s.reloj(`${f.dia}T08:00:00`);
  });

  const sola = async (datos: Fila = {}) => {
    const cita = await s.crear({ fecha: f.dia, ...datos });
    await s.a(`${f.dia}T15:00:10`);
    expect(await s.estado(cita)).toMatchObject({ estado: 'EN_CURSO', iniciada_sola: true, version: 2 });
    await s.reloj(`${f.dia}T15:12:00`);
    return cita;
  };
  const cambiar = ({ id_cita }: Fila, cambios: Fila, version = 2, puerta: 'agenda' | 'tutor' = 'agenda') =>
    s.e.llamar(
      'patch',
      `${puerta}/citas/${id_cita}`,
      { version, cambios },
      { usuario: puerta === 'agenda' ? s.coordinacion : s.ana, clave: clave() },
    );
  const cancelar = (cita: Fila, motivo = 'NO_PUEDE_TUTOR') =>
    s.actuar('agenda', cita, 'cancelar', { version: 2, motivo });
  const deshacer = (id: string) =>
    s.e.llamar('post', `agenda/operaciones/${id}/deshacer`, {}, { usuario: s.coordinacion, clave: clave() });
  const clases = () =>
    s.e.sql(
      `SELECT id_tutor::text AS tutor, estado_operativo AS estado, to_char(hora_llegada, 'HH24:MI') AS llegada
       FROM servicios_educativos.clase_por_hora WHERE hora_llegada::date = $1 ORDER BY id_clase`,
      [f.dia],
    );
  const porPagar = async () =>
    (
      await s.e.sql(
        `SELECT COUNT(*)::int AS n FROM contabilidad.v_pendientes_pago_tutor WHERE hora_llegada::date = $1`,
        [f.dia],
      )
    )[0].n;

  return { s, f, sola, cambiar, cancelar, deshacer, clases, porPagar };
}
