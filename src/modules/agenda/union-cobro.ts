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
  /**
   * Lo que cada alumno tenía pagado en caja para esa clase antes de cancelarla, con la llave `llaveDeSaldo`: una
   * cancelada ya lo soltó. En una falta sigue siendo suyo y no hace falta.
   */
  anticipos?: Map<string, string>;
}

export interface DeclaracionDeCita {
  declaracion: { id: string; numero: string; version: number; observacion: string | null } | null;
  numero_asiento: string | null;
  /** Una cancelación tardía observada se corrige aunque su cita siga cancelada. */
  observada: boolean;
}

/** Lo que decidió administración sobre la parte de una rebaja que pasa del límite. */
export interface RebajaResuelta {
  idCita: string;
  idEstudiante: string;
  aprobada: boolean;
  idPersona: string;
  motivo: string | null;
}

/** Para saber cuántos minutos de paquete tiene un alumno el día de esa clase. */
export interface AlumnoDeCita {
  idCita: string;
  idEstudiante: string;
  /** El día en que empezó de verdad; si todavía no empezó, el programado. */
  fecha: string;
}
export const llaveDeSaldo = (idCita: string, idEstudiante: string) => `${idCita}:${idEstudiante}`;

/**
 * Punto de unión entre la agenda y los cobros. La implementa `modules/cobros`.
 *
 * Todo método que escribe recibe el `manager` de la transacción de la agenda: la clase se
 * cierra y su declaración se registra juntas, o no pasa ninguna de las dos. Lanzar un
 * `ErrorNegocio` desde `registrar` (no cuadra, sin saldo) deshace también el cierre. Cuando se
 * llama, la transacción ya tiene el turno de la agenda.
 */
export abstract class UnionCobro {
  /** Primera declaración o corrección de una observada: lo decide quien la registra. */
  abstract registrar(manager: EntityManager, hecho: HechoAgenda): Promise<void>;
  /** Se deshizo la cancelación que originó el cargo. Sin declaración, no hace nada. */
  abstract retirar(manager: EntityManager, idsCita: string[], idPersona: string): Promise<void>;
  /** La clase ya se cerró: lo que estaba por autorizar pasa a descuento o a deuda. */
  abstract resolverRebaja(manager: EntityManager, rebaja: RebajaResuelta): Promise<void>;
  abstract leer(db: Db, idsCita: string[]): Promise<Map<string, DeclaracionDeCita>>;
  /**
   * Minutos de paquete que cada alumno puede usar en cada cita, con la llave `llaveDeSaldo`.
   * Lo que esa misma cita tiene reservado cuenta como disponible: al corregirla puede reusarlo.
   */
  abstract saldos(db: Db, alumnos: AlumnoDeCita[]): Promise<Map<string, number>>;
  /** Igual, en dinero: lo que cada alumno pagó de más y puede usar en esa cita. */
  abstract saldosAFavor(db: Db, alumnos: AlumnoDeCita[]): Promise<Map<string, string>>;
  /** De ese dinero, lo que se pagó en caja para esa misma clase: al cerrarla se propone usarlo. */
  abstract anticipos(db: Db, alumnos: AlumnoDeCita[]): Promise<Map<string, string>>;
}
