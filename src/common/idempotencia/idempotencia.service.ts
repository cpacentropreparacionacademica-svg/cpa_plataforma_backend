import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { DataSource, EntityManager } from 'typeorm';
import { ErrorNegocio } from '../errors/error-negocio';
import { esConflictoPasajero, toHttpDatabaseException } from '../utils/database-error.util';
import { SolicitudIdempotente } from './idempotencia.decorator';

const SIN_SESION = '0';
const INTENTOS = 3;
const PURGA_CADA_MS = 60 * 60 * 1000;

/** JSON con las claves ordenadas: el mismo contenido da siempre la misma huella. */
export function jsonCanonico(valor: unknown): string {
  if (valor === null || typeof valor !== 'object') return JSON.stringify(valor) ?? 'null';
  if (valor instanceof Date) return JSON.stringify(valor);
  if (Array.isArray(valor)) return `[${valor.map(jsonCanonico).join(',')}]`;
  const objeto = valor as Record<string, unknown>;
  const pares = Object.keys(objeto)
    .filter((clave) => objeto[clave] !== undefined)
    .sort()
    .map((clave) => `${JSON.stringify(clave)}:${jsonCanonico(objeto[clave])}`);
  return `{${pares.join(',')}}`;
}

export function huellaDe(operacion: string, contenido: unknown): string {
  return createHash('sha256')
    .update(`${operacion}\n${jsonCanonico(contenido)}`)
    .digest('hex');
}

/**
 * Ejecuta una operación de negocio dentro de UNA transacción y, si llega una clave de
 * idempotencia, como mucho una vez por usuario y clave.
 *
 * El registro de la clave se guarda en la misma transacción que el documento, así que
 * nunca hay clave sin documento ni documento sin clave:
 *   - un fallo revierte ambos y la clave queda libre para reintentar;
 *   - dos envíos simultáneos chocan en la clave primaria: el segundo espera al primero y
 *     responde con su mismo resultado.
 *
 * Uso:
 *   return this.idempotencia.ejecutar('venta-producto.registrar', solicitud, payload,
 *     (manager) => this.registrarVenta(manager, payload));
 */
@Injectable()
export class IdempotenciaService {
  private readonly logger = new Logger(IdempotenciaService.name);
  private ultimaPurga = 0;

  constructor(private readonly dataSource: DataSource) {}

  async ejecutar<T>(
    operacion: string,
    solicitud: SolicitudIdempotente | undefined,
    contenido: unknown,
    trabajo: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    try {
      if (!solicitud?.clave) return await this.transaccion(trabajo);

      const idUsuario = solicitud.idUsuario ?? SIN_SESION;
      const { clave } = solicitud;
      const huella = huellaDe(operacion, contenido);

      const resultado = await this.transaccion(async (manager) => {
        if (await this.reservar(manager, idUsuario, clave, operacion, huella)) {
          const respuesta = await trabajo(manager);
          await manager.query(
            `UPDATE infraestructura.operacion_idempotente SET respuesta = $3::json WHERE id_usuario = $1 AND clave = $2`,
            [idUsuario, clave, JSON.stringify(respuesta ?? null)],
          );
          return { respuesta, repetida: false };
        }
        return { respuesta: await this.recuperar<T>(manager, idUsuario, clave, huella), repetida: true };
      });

      if (resultado.repetida) solicitud.alRepetir?.();
      else this.purgarVencidas();
      return resultado.respuesta;
    } catch (error) {
      throw toHttpDatabaseException(error) ?? error;
    }
  }

  /** Repite la transacción completa si PostgreSQL la deshizo por un choque con otra. */
  private async transaccion<T>(trabajo: (manager: EntityManager) => Promise<T>): Promise<T> {
    for (let intento = 1; ; intento += 1) {
      try {
        return await this.dataSource.transaction(trabajo);
      } catch (error) {
        if (intento >= INTENTOS || !esConflictoPasajero(error)) throw error;
        await new Promise((seguir) => setTimeout(seguir, 20 * intento + Math.random() * 80));
      }
    }
  }

  /** `true` si esta transacción es la dueña de la clave. Espera si otra la está usando. */
  private async reservar(manager: EntityManager, idUsuario: string, clave: string, operacion: string, huella: string) {
    const filas = (await manager.query(
      `INSERT INTO infraestructura.operacion_idempotente AS o (id_usuario, clave, operacion, huella)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id_usuario, clave) DO UPDATE
         SET operacion = EXCLUDED.operacion, huella = EXCLUDED.huella, respuesta = NULL,
             fecha_registro = now(), expira_en = now() + interval '30 days'
         WHERE o.expira_en < now()
       RETURNING clave`,
      [idUsuario, clave, operacion, huella],
    )) as unknown[];
    return filas.length > 0;
  }

  private async recuperar<T>(manager: EntityManager, idUsuario: string, clave: string, huella: string): Promise<T> {
    const [fila] = (await manager.query(
      `SELECT huella, respuesta FROM infraestructura.operacion_idempotente WHERE id_usuario = $1 AND clave = $2`,
      [idUsuario, clave],
    )) as Array<{ huella: string; respuesta: T }>;

    if (!fila) {
      throw new ErrorNegocio(HttpStatus.CONFLICT, 'El envío anterior no terminó. Vuelve a intentarlo.', {
        code: 'REINTENTAR',
      });
    }
    if (fila.huella !== huella) {
      throw new ErrorNegocio(
        HttpStatus.CONFLICT,
        'Este envío ya se registró antes con otros datos. Revisa lo registrado y empieza un documento nuevo.',
        { code: 'IDEMPOTENCIA_CONTENIDO_DISTINTO' },
      );
    }
    return fila.respuesta;
  }

  /** Limpieza ocasional y fuera de la operación: si falla, no afecta a quien cobra. */
  private purgarVencidas(): void {
    if (Date.now() - this.ultimaPurga < PURGA_CADA_MS) return;
    this.ultimaPurga = Date.now();
    this.dataSource
      .query(`DELETE FROM infraestructura.operacion_idempotente WHERE expira_en < now()`)
      .catch((error: unknown) => this.logger.warn(`No se purgaron claves vencidas: ${(error as Error).message}`));
  }
}
