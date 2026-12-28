import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';

export interface LlaveGuardada {
  id_credencial: string;
  clave_publica: Buffer;
  contador: number;
}

/** `ACTIVAR` queda atado a la sesión que lo pidió; `ENTRAR` todavía no sabe de quién es. */
export type PropositoReto = { para: 'ACTIVAR'; idSesion: string } | { para: 'ENTRAR' };

const sesionDe = (p: PropositoReto): string | null => (p.para === 'ACTIVAR' ? p.idSesion : null);

@Injectable()
export class LlavesRepository {
  constructor(private readonly dataSource: DataSource) {}

  /** De paso borra los vencidos: nadie más los limpia. */
  async guardarReto(retoHash: string, proposito: PropositoReto, minutos: number): Promise<void> {
    await this.dataSource.query(
      `DELETE FROM seguridad.reto_llave WHERE reto_hash IN (
         SELECT reto_hash FROM seguridad.reto_llave WHERE vence < now() LIMIT 100 FOR UPDATE SKIP LOCKED)`,
    );
    await this.dataSource.query(
      `INSERT INTO seguridad.reto_llave (reto_hash, proposito, id_sesion, vence)
       VALUES ($1, $2, $3, clock_timestamp() + make_interval(mins => $4))`,
      [retoHash, proposito.para, sesionDe(proposito), minutos],
    );
  }

  /** Sirve una vez, aunque lo que venga después falle. De dos a la vez, solo una lo consigue. */
  async gastarReto(retoHash: string, proposito: PropositoReto): Promise<boolean> {
    const [filas] = (await this.dataSource.query(
      `DELETE FROM seguridad.reto_llave
        WHERE reto_hash = $1 AND proposito = $2 AND id_sesion IS NOT DISTINCT FROM $3::bigint AND vence > clock_timestamp()
        RETURNING reto_hash`,
      [retoHash, proposito.para, sesionDe(proposito)],
    )) as [unknown[], number];
    return filas.length === 1;
  }

  async crear(db: EntityManager, idEquipo: string, llave: LlaveGuardada, sincronizable: boolean): Promise<void> {
    await db.query(
      `INSERT INTO seguridad.equipo_llave (id_equipo, id_credencial, clave_publica, contador, sincronizable)
       VALUES ($1, $2, $3, $4, $5)`,
      [idEquipo, llave.id_credencial, llave.clave_publica, llave.contador, sincronizable],
    );
  }

  /** Con el equipo ya bloqueado. */
  async deEquipo(db: EntityManager, idEquipo: string): Promise<LlaveGuardada | null> {
    const [fila] = (await db.query(
      `SELECT id_credencial, clave_publica, contador::float8 AS contador FROM seguridad.equipo_llave WHERE id_equipo = $1`,
      [idEquipo],
    )) as LlaveGuardada[];
    return fila ?? null;
  }

  async anotarUso(db: EntityManager, idEquipo: string, contador: number): Promise<void> {
    await db.query(`UPDATE seguridad.equipo_confianza SET ultimo_uso = clock_timestamp() WHERE id_equipo = $1`, [idEquipo]);
    await db.query(`UPDATE seguridad.equipo_llave SET contador = $2 WHERE id_equipo = $1 AND contador <> $2`, [
      idEquipo,
      contador,
    ]);
  }

  async renovar(db: EntityManager, idEquipo: string, vence: Date): Promise<void> {
    await db.query(`UPDATE seguridad.equipo_confianza SET vence = $2 WHERE id_equipo = $1`, [idEquipo, vence]);
  }
}
