import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

/** Con más, se olvida el que lleva más tiempo sin usarse. */
export const MAXIMO_EQUIPOS = 10;

export interface EquipoGuardado {
  id: string;
  id_persona: string;
  actuales: string[];
  anterior: string | null;
  /** La anterior todavía vale porque pudo perderse la respuesta. */
  anterior_vale: boolean;
  huella: string;
  vigente: boolean;
  revocado: boolean;
}

export type MotivoRevocado = 'QUITADO' | 'REEMPLAZADO' | 'CREDENCIAL_REPETIDA';

@Injectable()
export class EquiposRepository {
  constructor(private readonly dataSource: DataSource) {}

  transaccion<T>(hacer: (db: EntityManager) => Promise<T>): Promise<T> {
    return this.dataSource.transaction(hacer);
  }

  async personaDe(selectorHash: string): Promise<string | null> {
    const [fila] = (await this.dataSource.query(
      `SELECT id_persona::text FROM seguridad.equipo_confianza WHERE selector_hash = $1`,
      [selectorHash],
    )) as Array<{ id_persona: string }>;
    return fila?.id_persona ?? null;
  }

  /**
   * Lo primero en toda operación con equipos, en el mismo orden que un cambio de clave: o el cambio va
   * antes y aquí ya se ve, o va después y revoca lo que se haga ahora. Las de una misma cuenta pasan de a
   * una. Devuelve el hash de la clave; nada si está inactiva, que igual queda bloqueada.
   */
  async bloquearCuenta(db: EntityManager, idPersona: string): Promise<string | null> {
    const [fila] = (await db.query(
      `SELECT CASE WHEN lower(COALESCE(estado_registro, 'activo')) = 'activo' THEN contrasena_hash END AS contrasena_hash
         FROM persona.persona_usuario WHERE id_persona = $1 FOR NO KEY UPDATE`,
      [idPersona],
    )) as Array<{ contrasena_hash: string | null }>;
    return fila?.contrasena_hash ?? null;
  }

  async bloquearEquipo(db: EntityManager, selectorHash: string): Promise<EquipoGuardado> {
    const [fila] = (await db.query(
      `SELECT id_equipo::text AS id, id_persona::text, actual_hash AS actuales, anterior_hash AS anterior,
              COALESCE(anterior_hasta > clock_timestamp(), false) AS anterior_vale, equipo_hash AS huella,
              revocado IS NULL AND vence > clock_timestamp() AS vigente, revocado IS NOT NULL AS revocado
         FROM seguridad.equipo_confianza WHERE selector_hash = $1 FOR UPDATE`,
      [selectorHash],
    )) as EquipoGuardado[];
    return fila;
  }

  /** La sesión que registra: con clave, abierta hace poco y todavía activa. */
  async sesionConClave(db: EntityManager, idSesion: string | undefined, idPersona: string, minutos: number, dias: number) {
    const [fila] = (await db.query(
      `SELECT metadata->>'deviceTokenHash' AS huella, timestamp_login + make_interval(days => $4) AS vence
         FROM seguridad.sesion
        WHERE id_sesion = $1 AND id_persona = $2 AND esta_activa AND tipo_login = 'PASSWORD'
          AND timestamp_login > clock_timestamp() - make_interval(mins => $3)
        FOR SHARE`,
      [idSesion ?? null, idPersona, minutos, dias],
    )) as Array<{ huella: string | null; vence: Date }>;
    return fila ?? null;
  }

  async crear(
    db: EntityManager,
    datos: { idPersona: string; nombre: string; selectorHash: string; hash: string; huella: string; vence: Date },
  ): Promise<string> {
    await this.hacerLugar(db, datos.idPersona, datos.huella);
    const [{ id }] = (await db.query(
      `INSERT INTO seguridad.equipo_confianza (id_persona, nombre, selector_hash, actual_hash, equipo_hash, vence)
       VALUES ($1, $2, $3, ARRAY[$4::text], $5, $6) RETURNING id_equipo::text AS id`,
      [datos.idPersona, datos.nombre, datos.selectorHash, datos.hash, datos.huella, datos.vence],
    )) as Array<{ id: string }>;
    return id;
  }

  /** El mismo equipo se reemplaza; además se deja lugar para uno. `conservar`: el que se está renovando. */
  async hacerLugar(db: EntityManager, idPersona: string, huella: string, conservar = '0'): Promise<void> {
    await db.query(
      `UPDATE seguridad.equipo_confianza SET revocado = clock_timestamp(), motivo = 'REEMPLAZADO'
        WHERE id_persona = $1 AND revocado IS NULL AND id_equipo <> $3
          AND (equipo_hash = $2 OR id_equipo IN (
                SELECT id_equipo FROM seguridad.equipo_confianza
                 WHERE id_persona = $1 AND revocado IS NULL AND equipo_hash <> $2 AND vence > now()
                 ORDER BY COALESCE(ultimo_uso, creado) DESC, id_equipo DESC OFFSET ${MAXIMO_EQUIPOS - 1}))`,
      [idPersona, huella, conservar],
    );
  }

  /** Se usó una vigente: pasa a ser la anterior y las demás dejan de valer. */
  async rotar(db: EntityManager, id: string, usada: string, nueva: string, minutos: number): Promise<void> {
    await db.query(
      `UPDATE seguridad.equipo_confianza
          SET actual_hash = ARRAY[$3::text], anterior_hash = $2,
              anterior_hasta = clock_timestamp() + make_interval(mins => $4), ultimo_uso = clock_timestamp()
        WHERE id_equipo = $1`,
      [id, usada, nueva, minutos],
    );
  }

  /** Repitió la anterior a tiempo: no se sabe cuál respuesta guardó, así que valen todas. El plazo no se alarga. */
  async agregarActual(db: EntityManager, id: string, nueva: string): Promise<void> {
    await db.query(
      `UPDATE seguridad.equipo_confianza SET actual_hash = actual_hash || $2::text, ultimo_uso = clock_timestamp()
        WHERE id_equipo = $1`,
      [id, nueva],
    );
  }

  async revocar(db: EntityManager, id: string, motivo: MotivoRevocado): Promise<void> {
    await db.query(
      `UPDATE seguridad.equipo_confianza SET revocado = clock_timestamp(), motivo = $2
        WHERE id_equipo = $1 AND revocado IS NULL`,
      [id, motivo],
    );
  }

  /** Cierra lo que ese equipo tenga abierto, menos la sesión de quien lo pide. */
  async cerrarSesiones(db: EntityManager, idPersona: string, huella: string, conservar = ''): Promise<void> {
    await db.query(`SELECT set_config('cpa.conservar_sesion', $1, true)`, [conservar]);
    await db.query(
      `UPDATE seguridad.sesion
          SET esta_activa = false, timestamp_logout = GREATEST(clock_timestamp(), timestamp_login), tipo_logout = 'EQUIPO_QUITADO'
        WHERE id_persona = $1 AND esta_activa AND metadata->>'deviceTokenHash' = $2 AND id_sesion::text <> $3`,
      [idPersona, huella, conservar],
    );
  }

  /** Los que todavía sirven para entrar. */
  async listar(idPersona: string, idSesion?: string) {
    return (await this.dataSource.query(
      `SELECT e.id_equipo::text AS id, e.nombre, e.creado, e.ultimo_uso, e.vence,
              e.equipo_hash IS NOT DISTINCT FROM (SELECT s.metadata->>'deviceTokenHash' FROM seguridad.sesion s
                WHERE s.id_sesion = $2 AND s.id_persona = $1) AS este_equipo
         FROM seguridad.equipo_confianza e
        WHERE e.id_persona = $1 AND e.revocado IS NULL AND e.vence > now()
        ORDER BY COALESCE(e.ultimo_uso, e.creado) DESC, e.id_equipo DESC`,
      [idPersona, idSesion ?? null],
    )) as Array<Record<string, unknown>>;
  }

  /** De quién es, si todavía no se quitó. */
  async buscar(id: string): Promise<{ id_persona: string; selector_hash: string } | null> {
    const [fila] = (await this.dataSource.query(
      `SELECT id_persona::text, selector_hash FROM seguridad.equipo_confianza WHERE id_equipo = $1 AND revocado IS NULL`,
      [id],
    )) as Array<{ id_persona: string; selector_hash: string }>;
    return fila ?? null;
  }
}
