import { Injectable } from '@nestjs/common';
import { regla } from '../agenda.errores';
import { aMomento } from '../dominio/fechas';
import type { Plan } from '../dominio/tipos';
import { CIERRE_DEL_TUTOR } from './citas.lectura';
import type { CitaFila } from './citas.repository';
import { MotorAgendaService, Turno } from './motor-agenda.service';

/**
 * Coordinación puede quitarle el inicio a una clase en curso, la iniciara el reloj o una persona, y
 * aunque el tutor ya abriera su cierre: el tutor se enfermó, se cambia de aula o se suma un alumno.
 *
 * La clase que se abrió queda anulada, así que no se paga, y la cita vuelve a PROGRAMADA con su
 * número. Desde ahí se cancela o se cambia como cualquier otra. Si su hora sigue vigente, el reloj la
 * reanuda; con el mismo tutor y a la misma hora, desde que se había iniciado (`cita.inicio_quitado`).
 */
@Injectable()
export class InicioAutomaticoService {
  constructor(private readonly motor: MotorAgendaService) {}

  /** Para cancelarla o cambiarla: una programada o, por la puerta de coordinación, una en curso. */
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
    return this.anular(turno, cita);
  }

  /**
   * Quitar el inicio dejando la clase en una hora que ya pasó la perdería: el reloj no la iniciaría
   * otra vez y el tutor que sí la dio no podría cerrarla. `version`, la que tenía antes de `tomar`.
   */
  exigirPorDelante({ ahora }: Turno, tocada: CitaFila, version: number, { fecha, fin }: Plan): void {
    const habiaEmpezado = tocada.version !== version;
    if (habiaEmpezado && aMomento(fecha, fin) <= ahora) {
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
    // Su hora de fin sería la de la clase que venga después. Quien la dé vuelve a abrir el cierre.
    await manager.query(`DELETE FROM servicios_educativos.cita_cierre WHERE id_cita = $1`, [id_cita]);
    await manager.query(
      `UPDATE servicios_educativos.cita
          SET estado = 'PROGRAMADA', id_clase = NULL, iniciada_sola = false, iniciada_por = NULL, iniciada_motivo = NULL, id_usuario_modificacion = $2 WHERE id_cita = $1`,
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

  private async cierreEmpezado({ manager }: Turno, id: string): Promise<boolean> {
    const [{ empezado }] = (await manager.query(
      `SELECT ${CIERRE_DEL_TUTOR('c')} AS empezado FROM servicios_educativos.cita c WHERE c.id_cita = $1`,
      [id],
    )) as Array<{ empezado: boolean }>;
    return empezado;
  }
}
