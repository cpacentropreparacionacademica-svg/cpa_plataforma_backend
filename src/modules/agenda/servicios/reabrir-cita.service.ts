import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { conflicto } from '../agenda.errores';
import { aCentavos } from '../dominio/dinero';
import type { VolverAProgramadaDto } from '../dto/dictado.dto';
import { UnionCobro } from '../union-cobro';
import { presentes, Rebaja, rebajaDe, SIN_REBAJA } from './cita-plan';
import { AHORA } from './citas.lectura';
import type { AlumnoFila, CitaFila } from './citas.repository';
import { DictadoService } from './dictado.service';
import { MotorAgendaService, Turno } from './motor-agenda.service';
import type { SesionAgenda } from './sesion-agenda.service';

const COLUMNAS = Object.keys(SIN_REBAJA) as Array<keyof Rebaja>;

/**
 * Coordinación vuelve a programar una clase que se cerró por error: era otra, sí llegó alguien o faltaba un
 * alumno. Queda como si no se hubiera cerrado: se retira lo declarado, vuelven las horas de paquete y el
 * anticipo, y no hay nada que pagarle al tutor. Conserva su número y todo queda en el historial.
 *
 * Solo mientras contabilidad no la confirmó ni entró en una liquidación. Si su hora no terminó, el reloj la
 * reanuda; si ya pasó, se registra, se cambia o se cancela como cualquier programada.
 */
@Injectable()
export class ReabrirCitaService {
  constructor(
    private readonly motor: MotorAgendaService,
    private readonly dictado: DictadoService,
    private readonly union: UnionCobro,
  ) {}

  volver(sesion: SesionAgenda, id: string, cuerpo: VolverAProgramadaDto, solicitud: SolicitudIdempotente) {
    this.motor.exigirClave(solicitud);
    return this.motor.ejecutar(sesion, 'volver-a-programada', solicitud, { id, ...cuerpo }, async (turno) => {
      const mensaje = 'Solo vuelve a programada una clase ya cerrada que contabilidad todavía no confirmó.';
      const estados: Array<CitaFila['estado']> = ['POR_CONFIRMAR', 'OBSERVADA', 'NO_ASISTIO'];
      const cita = await this.motor.tomar(turno, id, cuerpo.version, estados, mensaje);
      await this.exigirSinPagar(turno.manager, cita);
      const { hora_inicio_real: inicio } = await this.motor.vista(turno, id);
      await this.dictado.exigirPeriodoAbierto(turno, (inicio ?? cita.inicio).slice(0, 10));
      await this.union.retirar(turno.manager, [id], sesion.idPersona);
      await this.soltar(turno, cita, cuerpo.motivo);
      for (const alumno of cita.alumnos.filter(({ id_estudiante: suyo }) => presentes(cita).includes(suyo))) {
        await this.comoAntes(turno, id, alumno);
      }
      return this.motor.vista(turno, id);
    });
  }

  private async exigirSinPagar(manager: EntityManager, { id_cita, id_clase }: CitaFila): Promise<void> {
    const [liquidada] = (await manager.query(
      `SELECT COALESCE(p.numero, 'N.º ' || p.id_pago_tutor) AS numero
         FROM contabilidad.pago_tutor_detalle d JOIN contabilidad.pago_tutor p USING (id_pago_tutor)
        WHERE d.vigente AND (d.id_cita = $1 OR d.id_clase = $2) LIMIT 1`,
      [id_cita, id_clase],
    )) as Array<{ numero: string }>;
    if (!liquidada) return;
    throw conflicto(
      'CLASE_LIQUIDADA',
      `Esta clase ya está en la liquidación ${liquidada.numero} del tutor: anúlala antes de volver a programarla.`,
    );
  }

  /** La cita suelta su clase, que queda anulada, y con ella lo que se le debía al tutor. */
  private async soltar({ manager, sesion }: Turno, { id_cita, id_clase }: CitaFila, motivo: string): Promise<void> {
    await manager.query(`DELETE FROM servicios_educativos.cita_cierre WHERE id_cita = $1`, [id_cita]);
    await manager.query(`SELECT set_config('cpa.agenda_reabrir', 'si', true)`);
    await manager.query(
      `UPDATE servicios_educativos.cita
          SET estado = 'PROGRAMADA', id_clase = NULL, iniciada_sola = false, iniciada_por = NULL, iniciada_motivo = NULL,
              cerrada_por = NULL, cerrada_motivo = NULL, observacion = NULL, fin_sin_confirmar = false, fin_anotado = NULL,
              fin_correccion_motivo = NULL, pago_tutor_cargo = NULL, id_usuario_modificacion = $2,
              reabierta_motivo = $3, reabierta_por = $2, reabierta_en = ${AHORA} AT TIME ZONE 'America/La_Paz'
        WHERE id_cita = $1`,
      [id_cita, sesion.idPersona, motivo],
    );
    await manager.query(`SELECT set_config('cpa.agenda_reabrir', '', true)`);
    if (!id_clase) return;
    await manager.query(`SELECT set_config('cpa.agenda_motor', 'si', true)`);
    await manager.query(
      `UPDATE servicios_educativos.clase_por_hora SET estado_operativo = 'ANULADA', id_usuario_modificacion = $2 WHERE id_clase = $1`,
      [id_clase, sesion.idPersona],
    );
    await manager.query(`SELECT set_config('cpa.agenda_motor', '', true)`);
  }

  /** Sin asistencia ni cargo, y con la rebaja que tenía antes de cerrar. */
  private async comoAntes({ manager, sesion }: Turno, id: string, alumno: AlumnoFila): Promise<void> {
    const [{ previa }] = (await manager.query(
      `SELECT rebaja_previa AS previa FROM servicios_educativos.cita_estudiante WHERE id_cita = $1 AND id_estudiante = $2`,
      [id, alumno.id_estudiante],
    )) as Array<{ previa: Rebaja | null }>;
    const rebaja = rebajaDe(previa && !resueltaDespues(alumno, previa) ? previa : alumno);
    await manager.query(
      `UPDATE servicios_educativos.cita_estudiante
          SET estado = 'PROGRAMADO', cargo = NULL, rebaja_previa = NULL, id_usuario_modificacion = $3,
              ${COLUMNAS.map((columna, i) => `${columna} = $${i + 4}`).join(', ')}
        WHERE id_cita = $1 AND id_estudiante = $2`,
      [id, alumno.id_estudiante, sesion.idPersona, ...COLUMNAS.map((columna) => rebaja[columna])],
    );
  }
}

/** Es la misma rebaja de antes y administración ya la aprobó o la rechazó: esa decisión no se pierde. */
const resueltaDespues = (ahora: Rebaja, previa: Rebaja) =>
  ahora.descuento_resuelto_por !== null &&
  (previa.descuento_autorizado !== ahora.descuento_autorizado ||
    previa.descuento_rechazado !== ahora.descuento_rechazado) &&
  aCentavos(ahora.descuento_monto) + aCentavos(ahora.descuento_rechazado) === aCentavos(previa.descuento_monto);
