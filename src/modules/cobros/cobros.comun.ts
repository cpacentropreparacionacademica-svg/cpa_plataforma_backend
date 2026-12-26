import { HttpStatus } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { CABECERA_IDEMPOTENCIA, SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { exigirFechaContable } from '../../common/utils/fecha-negocio.util';
import { conflicto, falta, noEncontrado, regla } from '../agenda/agenda.errores';
import { normalizarReferencia } from './dominio/cuadre';

export type Db = Pick<EntityManager, 'query'>;
export type Fila = Record<string, unknown>;

/** Espacio de bloqueos consultivos para lo que se debe a un tutor. El de alumnos es 3702. */
const BLOQUEO_TUTOR = 3703;
const BLOQUEO_ALUMNO = 3702;
const ID = /^[1-9]\d{0,17}$/;

export const nombreDe = (alias: string) => `CONCAT_WS(' ', ${alias}.nombres, ${alias}.apellidos)`;
/** Si al cerrar se cambió la hora en que se tocó terminar: de ella salen los minutos que se pagan. */
export const CORRECCION_FIN = `CASE WHEN c.fin_anotado IS NOT NULL THEN json_build_object(
         'hora_anotada', to_char(c.fin_anotado, 'YYYY-MM-DD"T"HH24:MI:SS'), 'motivo', c.fin_correccion_motivo) END AS correccion_fin`;

export const instante = (sql: string) => `to_char(${sql} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

export function exigirId(id: string, que: string): string {
  if (ID.test(id)) return id;
  throw noEncontrado(que);
}

/** Lo que mueve dinero se puede reintentar sin duplicarse, y por eso exige la clave. */
export function exigirClave(solicitud: SolicitudIdempotente): void {
  if (solicitud.clave) return;
  throw falta(CABECERA_IDEMPOTENCIA, `Falta la cabecera ${CABECERA_IDEMPOTENCIA}: evita registrar dos veces.`);
}

/** TypeORM devuelve `[filas, cantidad]` en un UPDATE o DELETE … RETURNING. */
export function devueltas<T = Fila>(resultado: unknown): T[] {
  const lista = resultado as unknown[];
  return (Array.isArray(lista[0]) ? lista[0] : lista) as T[];
}

/** Hoy en La Paz, con el mismo reloj que la agenda. */
export async function hoyDe(db: Db): Promise<string> {
  const [{ hoy }] = (await db.query(`SELECT servicios_educativos.fn_agenda_ahora()::date::text AS hoy`)) as Array<{
    hoy: string;
  }>;
  return hoy;
}

/** Fecha de un documento de cobro: hoy si no se indica; nunca en el futuro. */
export async function fechaDeDocumento(db: Db, pedida: string | null | undefined, campo = 'fecha'): Promise<string> {
  const hoy = await hoyDe(db);
  const fecha = pedida ? exigirFechaContable(pedida, campo) : hoy;
  if (fecha > hoy) throw regla('FECHA_INVALIDA', campo, 'La fecha no puede ser posterior a hoy.');
  return fecha;
}

export async function siguienteNumero(db: Db, serie: string, fecha: string): Promise<string> {
  const [{ numero }] = (await db.query(`SELECT infraestructura.fn_siguiente_numero($1, $2::date) AS numero`, [
    serie,
    fecha,
  ])) as Array<{ numero: string }>;
  return numero;
}

/** Siempre en orden: dos operaciones con los mismos alumnos se esperan, no se interbloquean. */
export async function bloquearAlumnos(db: Db, ids: Iterable<string>): Promise<void> {
  await db.query(
    `SELECT pg_advisory_xact_lock($1, id) FROM (SELECT DISTINCT unnest($2::int[]) AS id ORDER BY 1) alumnos`,
    [BLOQUEO_ALUMNO, [...ids]],
  );
}

export const bloquearTutor = (db: Db, idTutor: string): Promise<unknown> =>
  db.query(`SELECT pg_advisory_xact_lock($1, $2::int)`, [BLOQUEO_TUTOR, idTutor]);

/**
 * Da su número a los asientos de esta transacción. Se llama al final: desde aquí los demás
 * asientos de la gestión esperan a que ésta termine.
 */
export async function numerarAsientos(db: Db): Promise<void> {
  await db.query(`SET CONSTRAINTS contabilidad.trg_numerar_asiento IMMEDIATE`);
}

/** Un pago por QR respalda un solo documento. Dentro del mismo puede repetirse: un padre que paga por dos hijos. */
export async function anotarReferencia(db: Db, referencia: string, documento: string, index?: number): Promise<void> {
  const clave = normalizarReferencia(referencia);
  const anotada = (await db.query(
    `INSERT INTO contabilidad.referencia_qr AS r (referencia, documento) VALUES ($1, $2)
     ON CONFLICT (referencia) DO UPDATE SET documento = r.documento WHERE r.documento = EXCLUDED.documento
     RETURNING documento`,
    [clave, documento],
  )) as unknown[];
  if (anotada.length) return;
  const [otro] = (await db.query(`SELECT documento FROM contabilidad.referencia_qr WHERE referencia = $1`, [
    clave,
  ])) as Array<{ documento: string }>;
  throw new ErrorNegocio(
    HttpStatus.CONFLICT,
    `Ese comprobante de QR ya está en ${otro?.documento ?? 'otro documento'}. Revisa el número.`,
    { code: 'REFERENCIA_QR_REPETIDA', field: 'referencia_qr', index, datos: { documento: otro?.documento ?? null } },
  );
}

export const soltarReferencias = (db: Db, documento: string): Promise<unknown> =>
  db.query(`DELETE FROM contabilidad.referencia_qr WHERE documento = $1`, [documento]);

export const versionDeFila = (actual: unknown) =>
  new ErrorNegocio(
    HttpStatus.CONFLICT,
    'Otra persona cambió este registro. Ya ves la versión actual: revísala y vuelve a intentarlo.',
    { code: 'VERSION_DESACTUALIZADA', field: 'version_fila', datos: { actual } },
  );

export const separacion = (mensaje: string) =>
  new ErrorNegocio(HttpStatus.FORBIDDEN, mensaje, { code: 'SEPARACION_DE_FUNCIONES' });

/** Nadie prepara, paga ni deshace lo que le toca cobrar o rendir. */
export async function exigirOtraPersona(db: Db, idTutor: string, idPersona: string | undefined, que: string) {
  const [tutor] = (await db.query(`SELECT id_persona::text FROM persona.persona_tutor WHERE id_tutor = $1`, [
    idTutor,
  ])) as Array<{ id_persona: string }>;
  if (!tutor) throw noEncontrado('No se encontró al tutor.');
  if (tutor.id_persona === idPersona) throw separacion(`${que}: tiene que hacerlo otra persona.`);
}

export { conflicto, falta, noEncontrado, regla };
