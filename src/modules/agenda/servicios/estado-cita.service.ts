import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { noEncontrado, sinTransicion } from '../agenda.errores';
import type { EstadoCita } from '../dominio/tipos';

/**
 * Los pasos que da contabilidad sobre una clase ya cerrada. Los usa la bandeja del contador
 * (`modules/cobros`) con SU transacción: confirmar y generar el asiento ocurren juntos.
 *
 * Una cancelación tardía no pasa por aquí: la cita sigue CANCELADA y lo que se confirma u
 * observa es su declaración.
 */
@Injectable()
export class EstadoCitaService {
  observar(manager: EntityManager, idCita: string, idPersona: string, motivo: string): Promise<EstadoCita> {
    return this.pasar(manager, idCita, idPersona, 'OBSERVADA', motivo);
  }

  confirmar(manager: EntityManager, idCita: string, idPersona: string): Promise<EstadoCita> {
    return this.pasar(manager, idCita, idPersona, 'CONFIRMADA', null);
  }

  /** Al revertir su asiento vuelve a esperar confirmación. */
  devolver(manager: EntityManager, idCita: string, idPersona: string): Promise<EstadoCita> {
    return this.pasar(manager, idCita, idPersona, null, null);
  }

  private async pasar(
    manager: EntityManager,
    idCita: string,
    idPersona: string,
    estado: 'OBSERVADA' | 'CONFIRMADA' | null,
    observacion: string | null,
  ): Promise<EstadoCita> {
    await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
    const [cita] = (await manager.query(
      `SELECT estado, id_clase FROM servicios_educativos.cita WHERE id_cita = $1 AND estado_registro = 'Activo'`,
      [idCita],
    )) as Array<{ estado: EstadoCita; id_clase: string | null }>;
    if (!cita) throw noEncontrado('No se encontró la clase.');
    if (!estado && cita.estado !== 'CONFIRMADA') throw sinTransicion('Solo se devuelve una clase confirmada.');
    const destino = estado ?? (cita.id_clase ? 'POR_CONFIRMAR' : 'NO_ASISTIO');
    // La base valida la transición: aquí no se repite la lista.
    await manager.query(
      `UPDATE servicios_educativos.cita SET estado = $2, observacion = $3, id_usuario_modificacion = $4 WHERE id_cita = $1`,
      [idCita, destino, observacion, idPersona],
    );
    return destino;
  }
}
