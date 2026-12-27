import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { falta, parametro } from '../agenda/agenda.errores';
import { INSTANTE } from './avisos.sql';
import type { LeerAvisosDto, PreferenciasDto } from './avisos.dto';
import { EnvioService } from './envio/envio.service';

const POR_DEFECTO = {
  ...{ clase_pronto: true, minutos_antes: 15, clase_empieza: true },
  ...{ pendientes: true, curso_termina: true },
};
type Preferencias = typeof POR_DEFECTO;
const COLUMNAS = Object.keys(POR_DEFECTO) as Array<keyof Preferencias>;
const UTC = (columna: string) => `to_char(${columna} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

/** Los avisos de quien tiene la sesión. Ninguna consulta recibe de quién son. */
@Injectable()
export class BandejaService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly envios: EnvioService,
  ) {}

  async listar(idPersona: string, query: Record<string, unknown>) {
    const limite = Math.min(Math.max(Math.trunc(Number(query.limite)) || 30, 1), 100);
    const antesDe = String(query.antes_de ?? '');
    if (antesDe && !/^[1-9]\d{0,17}$/.test(antesDe)) throw parametro('antes_de', 'Vuelve a abrir tus avisos.');
    const [noLeidos, data] = await Promise.all([
      this.noLeidos(idPersona),
      this.dataSource.query(
        `SELECT id_aviso::text AS id, tipo, titulo, texto, enlace, ${UTC('creado')} AS creado, ${UTC('leido')} AS leido
           FROM servicios_educativos.aviso
          WHERE id_persona = $1 AND retirado IS NULL AND ($2::bigint IS NULL OR id_aviso < $2)
          ORDER BY id_aviso DESC LIMIT ${limite}`,
        [idPersona, antesDe || null],
      ),
    ]);
    return { no_leidos: noLeidos, data: data as unknown[] };
  }

  async leer(idPersona: string, { ids, todos }: LeerAvisosDto) {
    if (!todos && !ids?.length) throw falta('ids', 'Indica qué avisos leíste.');
    await this.dataSource.query(
      `UPDATE servicios_educativos.aviso SET leido = ${INSTANTE}
        WHERE id_persona = $1 AND leido IS NULL AND ($2 OR id_aviso = ANY ($3::bigint[]))`,
      [idPersona, todos === true, ids ?? []],
    );
    return { no_leidos: await this.noLeidos(idPersona) };
  }

  async preferencias(idPersona: string): Promise<Preferencias> {
    const [fila] = (await this.dataSource.query(
      `SELECT ${COLUMNAS.join(', ')} FROM servicios_educativos.aviso_preferencia WHERE id_persona = $1`,
      [idPersona],
    )) as Preferencias[];
    return fila ?? POR_DEFECTO;
  }

  async guardarPreferencias(idPersona: string, cambios: PreferenciasDto): Promise<Preferencias> {
    // Las columnas salen de aquí, no de lo que llegó. Nulo: esa no se tocó.
    await this.dataSource.query(
      `INSERT INTO servicios_educativos.aviso_preferencia AS p (id_persona, ${COLUMNAS.join(', ')})
       VALUES ($1, ${COLUMNAS.map((columna, i) => `COALESCE($${i + 2}, ${POR_DEFECTO[columna]})`).join(', ')})
       ON CONFLICT (id_persona) DO UPDATE
         SET ${COLUMNAS.map((columna, i) => `${columna} = COALESCE($${i + 2}, p.${columna})`).join(', ')}`,
      [idPersona, ...COLUMNAS.map((columna) => cambios[columna] ?? null)],
    );
    return this.preferencias(idPersona);
  }

  /** Un aviso de verdad, por el mismo camino, para comprobar que llega. Uno por minuto. */
  async probar(idPersona: string) {
    const { id, dispositivos } = await this.dataSource.transaction((manager) => this.crearPrueba(manager, idPersona));
    // Ya guardado: enviar habla con internet y no puede ir dentro de la transacción.
    return { dispositivos, enviados: await this.envios.enviar(id) };
  }

  private async crearPrueba(manager: EntityManager, idPersona: string) {
    // Dos toques a la vez esperan aquí: el segundo ya ve el aviso del primero.
    await manager.query(`SELECT pg_advisory_xact_lock(6002, hashint8($1::bigint))`, [idPersona]);
    const recientes = (await manager.query(
      `SELECT 1 FROM servicios_educativos.aviso
        WHERE id_persona = $1 AND tipo = 'PRUEBA' AND creado > ${INSTANTE} - interval '1 minute' LIMIT 1`,
      [idPersona],
    )) as unknown[];
    if (recientes.length) {
      throw new ErrorNegocio(HttpStatus.TOO_MANY_REQUESTS, 'Espera un minuto antes de enviar otra prueba.', {
        code: 'DEMASIADAS_SOLICITUDES',
      });
    }
    const [prueba] = (await manager.query(
      `WITH nuevo AS (
         INSERT INTO servicios_educativos.aviso (id_persona, tipo, titulo, texto, enlace, creado, vence)
         VALUES ($1, 'PRUEBA', 'Los avisos funcionan', 'Así te avisará CPA cuando llegue la hora de una clase.', '/calendario',
                 ${INSTANTE}, ${INSTANTE} + interval '5 minutes') RETURNING id_aviso, id_persona),
       envios AS (
         INSERT INTO servicios_educativos.aviso_envio (id_aviso, id_dispositivo, proximo)
         SELECT n.id_aviso, d.id_dispositivo, ${INSTANTE} FROM nuevo n JOIN servicios_educativos.aviso_dispositivo d USING (id_persona)
         RETURNING 1)
       SELECT id_aviso::text AS id, (SELECT COUNT(*)::int FROM envios) AS dispositivos FROM nuevo`,
      [idPersona],
    )) as Array<{ id: string; dispositivos: number }>;
    return prueba;
  }

  private async noLeidos(idPersona: string): Promise<number> {
    const [{ n }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS n FROM servicios_educativos.aviso WHERE id_persona = $1 AND retirado IS NULL AND leido IS NULL`,
      [idPersona],
    )) as Array<{ n: number }>;
    return n;
  }
}
