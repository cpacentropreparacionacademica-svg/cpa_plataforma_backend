import { Injectable } from '@nestjs/common';
import { conflicto, regla, sinTransicion } from '../agenda.errores';
import { aMomento } from '../dominio/fechas';
import type { Plan } from '../dominio/tipos';
import { CIERRE_DEL_TUTOR } from './citas.lectura';
import type { CitaFila } from './citas.repository';
import { MotorAgendaService, Turno } from './motor-agenda.service';

/**
 * Lo que inició el reloj, coordinación puede quitarlo: nadie dijo que la clase se esté dando.
 *
 * La clase que se abrió queda anulada, así que no se paga, y la cita vuelve a PROGRAMADA con su
 * número. Desde ahí se cancela o se cambia como cualquier otra. Si su hora sigue vigente, el reloj la
 * inicia otra vez.
 */
@Injectable()
export class InicioAutomaticoService {
  constructor(private readonly motor: MotorAgendaService) {}

  /** Para cancelarla o cambiarla: una programada o, por la puerta de coordinación, una que inició sola. */
  async tomar(turno: Turno, id: string, version: number, mensaje: string): Promise<CitaFila> {
    const { soloLoMio } = turno.sesion;
    const cita = await this.motor.tomar(
      turno,
      id,
      version,
      soloLoMio ? ['PROGRAMADA'] : ['PROGRAMADA', 'EN_CURSO'],
      mensaje,
    );
    if (cita.estado === 'PROGRAMADA') return cita;
    if (!cita.iniciada_sola) throw sinTransicion(mensaje);
    if (await this.cierreEmpezado(turno, id)) {
      throw conflicto('CIERRE_EMPEZADO', 'El tutor ya empezó a cerrar esta clase. Termina el cierre.');
    }
    return this.anular(turno, cita);
  }

  /**
   * Quitar el inicio dejando la clase en una hora que ya pasó la perdería: el reloj no la iniciaría
   * otra vez y el tutor que sí la dio no podría cerrarla. `version`, la que tenía antes de `tomar`.
   */
  exigirPorDelante({ ahora }: Turno, tocada: CitaFila, version: number, { fecha, fin }: Plan): void {
    const laInicioElReloj = tocada.version !== version;
    if (laInicioElReloj && aMomento(fecha, fin) <= ahora) {
      throw regla(
        'HORA_YA_PASO',
        'hora_fin',
        'Esta clase ya empezó y esa hora ya pasó. Pásala a más tarde, reprográmala o cancélala.',
      );
    }
  }

  /** ¿Lo único que pasó desde esa versión es que el reloj la inició? Entonces todavía se puede deshacer. */
  async soloLaInicioElReloj(turno: Turno, cita: CitaFila, version: number): Promise<boolean> {
    return (
      !turno.sesion.soloLoMio &&
      cita.estado === 'EN_CURSO' &&
      cita.iniciada_sola &&
      cita.version === version + 1 &&
      !(await this.cierreEmpezado(turno, cita.id_cita))
    );
  }

  async anular(turno: Turno, { id_cita, id_clase, fin }: CitaFila): Promise<CitaFila> {
    const { manager, sesion } = turno;
    // Lo que coordinación abrió por mirar: su hora sería la de fin de la clase que venga después.
    await manager.query(`DELETE FROM servicios_educativos.cita_cierre WHERE id_cita = $1`, [id_cita]);
    await manager.query(
      `UPDATE servicios_educativos.cita
          SET estado = 'PROGRAMADA', id_clase = NULL, iniciada_sola = false, id_usuario_modificacion = $2 WHERE id_cita = $1`,
      [id_cita, sesion.idPersona],
    );
    await manager.query(`SELECT set_config('cpa.agenda_motor', 'si', true)`);
    await manager.query(
      `UPDATE servicios_educativos.clase_por_hora
          SET estado_operativo = 'ANULADA', hora_salida = COALESCE(hora_salida, GREATEST(hora_llegada + interval '1 minute', LEAST($3::timestamp, $4::timestamp))),
              id_usuario_modificacion = $2 WHERE id_clase = $1`,
      [id_clase, sesion.idPersona, turno.ahora, fin],
    );
    await manager.query(`SELECT set_config('cpa.agenda_motor', '', true)`);
    return (await this.motor.leer(turno, id_cita)) as CitaFila;
  }

  /** La misma condición que decide `acciones`. */
  private async cierreEmpezado({ manager }: Turno, id: string): Promise<boolean> {
    const [{ empezado }] = (await manager.query(
      `SELECT ${CIERRE_DEL_TUTOR('c')} AS empezado FROM servicios_educativos.cita c WHERE c.id_cita = $1`,
      [id],
    )) as Array<{ empezado: boolean }>;
    return empezado;
  }
}
