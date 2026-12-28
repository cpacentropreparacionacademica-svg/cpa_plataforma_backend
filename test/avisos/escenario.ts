import { createHash } from 'crypto';
import { OpaqueSessionService } from '../../src/common/services/opaque-session.service';
import { EnvioService } from '../../src/modules/avisos/envio/envio.service';
import type { Peticion } from '../../src/modules/avisos/envio/mensajes';
import { Respuesta, Transporte } from '../../src/modules/avisos/envio/transporte';
import { RelojService } from '../../src/modules/avisos/reloj.service';
import type { Fila } from '../etapa1/entorno';
import { clave } from '../etapa3/agenda';
import { crearCursos, Cursos } from '../etapa7/cursos';
import { variablesDePrueba } from './equipos';

export interface Avisos extends Cursos {
  vuelta(): Promise<boolean>;
  /** Pone el reloj y da una vuelta. */
  a(momento: string): Promise<boolean>;
  bandeja(usuario: number): Promise<{ no_leidos: number; data: Fila[] }>;
  tipos(usuario: number): Promise<string[]>;
  estado(cita: Fila): Promise<Fila>;
  actuar(puerta: 'tutor' | 'agenda', cita: Fila, accion: string, cuerpo: Fila): Promise<Fila>;
  /** Lo que habría salido a internet. `responde` decide qué contesta el servicio. */
  salidas: Peticion[];
  responde: { con: (peticion: Peticion) => Respuesta };
  /** Abre una sesión real y la usa en las llamadas siguientes de esa persona. */
  sesion(usuario: number, equipo?: string): Promise<string>;
  registrar(usuario: number, alta: Fila): Promise<{ status: number; body: Fila }>;
  limpiar(): Promise<void>;
}

export async function crearAvisos(nombre: string, variables = variablesDePrueba()): Promise<Avisos> {
  Object.assign(process.env, variables);
  const s = (await crearCursos(nombre)) as Avisos;
  const { app, sql, llamar, ok } = s.e;

  s.salidas = [];
  s.responde = { con: () => ({ estado: 201 }) };
  const transporte = app.get(Transporte);
  // Ninguna prueba sale a internet.
  transporte.web = transporte.ios = async (peticion) => {
    s.salidas.push(peticion);
    return s.responde.con(peticion);
  };

  const sesiones = new Map<string, string>();
  const acceso = app.get(OpaqueSessionService);
  const simulada = acceso.getUserFromSessionToken.bind(acceso);
  acceso.getUserFromSessionToken = async (token) => {
    const usuario = await simulada(token);
    return usuario && { ...usuario, id_sesion: sesiones.get(String(token)) };
  };
  s.sesion = async (usuario, equipo) => {
    const huella = equipo ? createHash('sha256').update(equipo).digest('hex') : undefined;
    const [{ id_sesion }] = await sql(
      `INSERT INTO seguridad.sesion (id_persona, tipo_login, esta_activa, metadata) VALUES ($1, 'PASSWORD', true, $2) RETURNING id_sesion`,
      [usuario, JSON.stringify({ deviceTokenHash: huella })],
    );
    sesiones.set(String(usuario), String(id_sesion));
    return String(id_sesion);
  };

  // Crear también avisa a su tutor. Aquí solo se prepara el caso: ese aviso se prueba en `movidas-y-nuevas`.
  const callada =
    <P extends unknown[], T>(crear: (...datos: P) => Promise<T>) =>
    async (...datos: P): Promise<T> => {
      const [{ ultimo }] = await sql(`SELECT COALESCE(MAX(id_aviso), 0) AS ultimo FROM servicios_educativos.aviso`);
      const creada = await crear(...datos);
      await sql(`DELETE FROM servicios_educativos.aviso WHERE id_aviso > $1 AND tipo = 'CLASE_ASIGNADA'`, [ultimo]);
      return creada;
    };
  s.crear = callada(s.crear);
  s.curso = callada(s.curso);

  s.vuelta = async () => {
    const reloj = app.get(RelojService);
    const mio = await reloj.vuelta();
    await reloj.enviar();
    return mio;
  };
  s.a = async (momento) => {
    await s.reloj(momento);
    return s.vuelta();
  };
  s.bandeja = async (usuario) =>
    (await ok('get', 'avisos', undefined, { usuario })) as { no_leidos: number; data: Fila[] };
  s.tipos = async (usuario) => (await s.bandeja(usuario)).data.map(({ tipo }) => tipo).reverse();
  s.estado = async ({ id_cita }) =>
    (
      await sql(
        `SELECT c.estado, c.version_registro AS version, c.iniciada_sola, c.iniciada_por, c.numero,
                to_char(k.hora_llegada, 'HH24:MI:SS') AS llegada, k.id_usuario_creador
           FROM servicios_educativos.cita c LEFT JOIN servicios_educativos.clase_por_hora k USING (id_clase) WHERE c.id_cita = $1`,
        [id_cita],
      )
    )[0];
  s.actuar = (puerta, { id_cita }, accion, cuerpo) =>
    llamar('post', `${puerta}/citas/${id_cita}/${accion}`, cuerpo, {
      ...{ usuario: puerta === 'tutor' ? s.ana : s.coordinacion, clave: clave() },
    }) as unknown as Promise<Fila>;
  s.registrar = (usuario, alta) =>
    llamar('post', 'avisos/dispositivos', alta, { usuario }) as unknown as Promise<{ status: number; body: Fila }>;
  s.limpiar = async () => {
    s.salidas.length = 0;
    s.responde.con = () => ({ estado: 201 });
    await sql('DELETE FROM servicios_educativos.aviso');
    await sql('DELETE FROM servicios_educativos.aviso_dispositivo');
    await sql('DELETE FROM servicios_educativos.aviso_preferencia');
  };
  return s;
}

/** Otro servidor sobre la misma base: su propio reloj, con sus propias conexiones de la misma piscina. */
export function otroReloj({ e }: Avisos): RelojService {
  const original = e.app.get(RelojService) as unknown as Record<string, unknown>;
  const copia = Object.create(RelojService.prototype) as Record<string, unknown>;
  const envios = e.app.get(EnvioService);
  return new (copia.constructor as new (...partes: unknown[]) => RelojService)(
    ...[original.dataSource, original.dictado, original.avisos, envios],
    { get: (_: string, valor?: string) => valor },
  );
}
