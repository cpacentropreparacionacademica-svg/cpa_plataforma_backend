import { HttpStatus, Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { ErrorNegocio } from '../../common/errors/error-negocio';
import { CABECERA_IDEMPOTENCIA, SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../common/idempotencia/idempotencia.service';
import { PermissionService } from '../../common/services/permission.service';
import { sinTildes } from '../../common/utils/sql.util';
import { Cuerpo } from './dominio/cuerpo';

export type Fila = Record<string, unknown>;

/** Lo que recibe cada parte de una tarea: la transacción única y quién la hace. */
export interface Tarea {
  manager: EntityManager;
  actor?: string;
}

/** Texto comparable: sin tildes, mayúsculas ni espacios de más. */
export const comparable = (sql: string) => sinTildes(`regexp_replace(trim(${sql}), '\\s+', ' ', 'g')`);
export const activo = (alias: string) =>
  `LOWER(COALESCE(${alias}.estado_registro::text, 'activo')) IN ('activo', 'true')`;

/** Las palabras de un nombre: «María-José» y «maria jose» son las mismas. */
export const palabrasDe = (sql: string) =>
  `string_to_array(trim(regexp_replace(${sinTildes(sql)}, '[[:space:][:punct:]]+', ' ', 'g')), ' ')`;

/** Una tarea guiada: todo se guarda en una transacción, una sola vez por clave de envío. */
@Injectable()
export class RegistroService {
  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly permisos: PermissionService,
  ) {}

  ejecutar<T>(
    nombre: string,
    cuerpo: unknown,
    solicitud: SolicitudIdempotente,
    trabajo: (tarea: Tarea, cuerpo: Cuerpo) => Promise<T>,
  ): Promise<T> {
    if (!solicitud.clave) {
      throw new ErrorNegocio(
        HttpStatus.BAD_REQUEST,
        `Falta la cabecera ${CABECERA_IDEMPOTENCIA}: evita registrar dos veces.`,
        {
          code: 'DATO_OBLIGATORIO',
          field: CABECERA_IDEMPOTENCIA,
        },
      );
    }
    // Lo que la pantalla tenía a la vista no es lo que se registra: al recargar ya ve lo que se guardó, y sigue siendo el mismo envío.
    const loMismo = { ...(cuerpo as Record<string, unknown>), cuotas_vistas: undefined };
    return this.idempotencia.ejecutar(`registros.${nombre}`, solicitud, loMismo, (manager) =>
      trabajo({ manager, actor: solicitud.idUsuario }, Cuerpo.de(cuerpo)),
    );
  }

  puede({ manager, actor }: Tarea, permiso: string): Promise<boolean> {
    return actor ? this.permisos.hasPermission(actor, permiso, manager) : Promise.resolve(true);
  }

  /** La ruta pide el permiso principal; cada parte que además crea otra cosa pide el suyo. */
  async exigir(tarea: Tarea, permiso: string, que: string): Promise<void> {
    if (await this.puede(tarea, permiso)) return;
    throw new ErrorNegocio(HttpStatus.FORBIDDEN, `Tu usuario no puede ${que}. Pídelo a administración.`, {
      code: 'SIN_PERMISO',
    });
  }

  /** Dos personas registrando lo mismo a la vez: la segunda espera y ya encuentra lo de la primera. */
  async deAUno({ manager }: Tarea, que: string): Promise<void> {
    await manager.query(`SELECT pg_advisory_xact_lock(hashtextextended(${comparable('$1::text')}, 6006))`, [que]);
  }
}
