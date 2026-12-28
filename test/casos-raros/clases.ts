import type { Response } from 'supertest';
import { sumarDias } from '../../src/modules/agenda/dominio/fechas';
import { RelojService } from '../../src/modules/avisos/reloj.service';
import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { Calendario, crearCalendario } from '../etapa8/calendario';

export interface Clases extends Calendario {
  /** Cada prueba, en su propio lunes. */
  dia: string;
  /** Pone el reloj y da una vuelta: inicia lo que toca. */
  a(hora: string, dia?: string): Promise<void>;
  /** Pone el reloj, sin que nada empiece. */
  las(hora: string, dia?: string): Promise<void>;
  estado(cita: Fila): Promise<Fila>;
  vista(cita: Fila, usuario?: number): Promise<Fila>;
  cambiar(cita: Fila, cambios: Fila, mas?: Fila): Promise<Response>;
  /** Con la versión que tiene ahora. Tutor o coordinación, según quién. */
  hacer(cita: Fila, accion: string, cuerpo?: Fila, usuario?: number): Promise<Response>;
  cerrar(cita: Fila, alumnos: Fila[], mas?: Fila, usuario?: number): Promise<Response>;
  serie(semanas: number, datos?: Fila): Promise<Fila[]>;
  /** Minutos e importe de lo que está por pagar a un tutor en el día. */
  porPagar(tutor: string, hasta?: string): Promise<Array<{ minutos: number; importe: string }>>;
  confirmada(cita: Fila): Promise<void>;
}

export function clasesRaras(nombre: string): Clases {
  const s = {} as Clases;
  let semana = 0;
  beforeAll(async () => {
    Object.assign(s, { ...(await crearCalendario(nombre)), ...s });
  });
  beforeEach(async () => {
    s.dia = sumarDias('2027-03-01', 28 * semana++);
    await s.las('08:00:00');
  });
  afterAll(() => s.e?.cerrar());

  s.las = (hora, dia = s.dia) => s.reloj(`${dia}T${hora}`);
  s.a = async (hora, dia) => {
    await s.las(hora, dia);
    await s.e.app.get(RelojService).vuelta();
  };
  s.estado = async ({ id_cita }) =>
    (
      await s.e.sql(
        `SELECT c.estado, c.version_registro AS version, c.iniciada_sola, c.id_tutor::text AS tutor, c.numero, to_char(k.hora_llegada, 'HH24:MI') AS desde,
                to_char(k.hora_salida, 'HH24:MI') AS hasta,
                ARRAY(SELECT e.id_estudiante::text FROM servicios_educativos.cita_estudiante e
                       WHERE e.id_cita = c.id_cita AND e.estado <> 'RETIRADO' ORDER BY e.id_estudiante) AS alumnos
           FROM servicios_educativos.cita c LEFT JOIN servicios_educativos.clase_por_hora k USING (id_clase) WHERE c.id_cita = $1`,
        [id_cita],
      )
    )[0];
  const puerta = (usuario: number) => (usuario === s.ana || usuario === s.beto ? 'tutor' : 'agenda');
  s.vista = ({ id_cita }, usuario = s.coordinacion) =>
    s.e.ok('get', `${puerta(usuario)}/citas/${id_cita}`, undefined, { usuario });
  s.cambiar = async (cita, cambios, mas = {}) => {
    const { version } = await s.estado(cita);
    const cuerpo = { version, cambios, ...mas };
    return s.e.llamar('patch', `agenda/citas/${cita.id_cita}`, cuerpo, { usuario: s.coordinacion, clave: clave() });
  };
  s.hacer = async (cita, accion, cuerpo = {}, usuario = s.coordinacion) => {
    const { version } = await s.estado(cita);
    const enLugar = ['iniciar', 'cerrar', 'corregir', 'nadie-vino', 'registrar-dictada'].includes(accion);
    const motivo = enLugar && puerta(usuario) === 'agenda' ? { motivo_en_lugar: 'En lugar del tutor' } : {};
    const ruta = `${puerta(usuario)}/citas/${cita.id_cita}/${accion}`;
    return s.e.llamar('post', ruta, { version, ...motivo, ...cuerpo }, { usuario, clave: clave() });
  };
  s.cerrar = (cita, alumnos, mas = {}, usuario = s.ana) =>
    s.hacer(cita, 'cerrar', { alumnos: alumnos.map((alumno) => ({ falta: false, ...alumno })), ...mas }, usuario);
  s.serie = async (semanas, datos = {}) =>
    (
      await s.e.ok(
        'post',
        'agenda/citas',
        s.cita({ fecha: s.dia, repeticion: { dias: [1], termina: { tras: semanas } }, ...datos }),
        { usuario: s.coordinacion, clave: clave() },
      )
    ).citas;
  s.porPagar = async (tutor, hasta = s.dia) =>
    (
      await s.e.sql(
        `SELECT segundos / 60.0 AS minutos, importe::text FROM contabilidad.v_pendientes_pago_tutor
          WHERE id_tutor = $1 AND hora_llegada::date BETWEEN $2 AND $3 ORDER BY hora_llegada`,
        [tutor, s.dia, hasta],
      )
    ).map(({ minutos, importe }) => ({ minutos: Number(minutos), importe }));
  s.confirmada = async ({ id_cita }) => {
    const { status, body } = await s.confirmar(await s.declaracion(id_cita));
    if (status !== 200) throw new Error(`confirmar respondió ${status}: ${JSON.stringify(body)}`);
  };
  return s;
}
