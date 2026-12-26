import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { AlumnoCierreDto } from './dto/dictado.dto';
import type { Db } from './servicios/sesion-agenda.service';

export type OrigenCobro = 'CLASE' | 'FALTA' | 'CANCELACION_TARDIA';

/** Lo que pasó en la agenda y puede originar un cobro. */
export interface HechoAgenda {
  origen: OrigenCobro;
  idCita: string;
  idPersona: string;
  /** Solo si alguien lo hizo en lugar del tutor. */
  motivoEnLugar: string | null;
  /** Lo declarado al cerrar. En una falta o cancelación tardía el cargo está en `cita_estudiante`. */
  alumnos: AlumnoCierreDto[] | null;
}

export interface DeclaracionDeCita {
  declaracion: { id: string; numero: string; version: number; observacion: string | null } | null;
  numero_asiento: string | null;
}

/**
 * Punto de unión con la declaración de cobro (etapa 4).
 *
 * Todo método que escribe recibe el `manager` de la transacción de la agenda: la clase se
 * cierra y su declaración se registra juntas, o no pasa ninguna de las dos. Lanzar un
 * `ErrorNegocio` desde `registrar` (no cuadra, sin saldo) deshace también el cierre.
 *
 * Para conectarla: una clase que la extienda y `{ provide: UnionCobro, useClass: … }` en
 * `AgendaModule`. Cuando se llama, la transacción ya tiene el turno de la agenda.
 */
export abstract class UnionCobro {
  abstract registrar(manager: EntityManager, hecho: HechoAgenda): Promise<void>;
  /** Se deshizo la cancelación que originó el cargo. */
  abstract retirar(manager: EntityManager, idsCita: string[]): Promise<void>;
  abstract leer(db: Db, idsCita: string[]): Promise<Map<string, DeclaracionDeCita>>;
  /** Minutos de paquete disponibles por estudiante. */
  abstract saldos(db: Db, idsEstudiante: string[]): Promise<Map<string, number>>;
}

/** Mientras no existe la declaración: lo enviado queda guardado en `cita_cierre.enviado`. */
@Injectable()
export class SinDeclaracion extends UnionCobro {
  async registrar(): Promise<void> {}
  async retirar(): Promise<void> {}
  async leer(): Promise<Map<string, DeclaracionDeCita>> {
    return new Map();
  }
  async saldos(): Promise<Map<string, number>> {
    return new Map();
  }
}
