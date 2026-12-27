import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { conIndice } from '../../../common/errors/error-negocio';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { aCentavos } from '../../agenda/dominio/dinero';
import {
  bloquearAlumnos,
  conflicto,
  exigirClave,
  exigirNoSerAlumno,
  fechaDeDocumento,
  hoyDe,
  nombreDe,
  numerarAsientos,
  regla,
} from '../cobros.comun';
import { CuentasCobrosService } from '../cuentas-cobros.service';
import { AsientoPaqueteService } from './asiento-paquete.service';
import type { ProrrogarPaqueteDto, VencerPaquetesDto } from './paquetes.dto';
import { PaquetesLectura } from './paquetes.lectura';
import { VALE } from './reservas.service';
import { exigirConfirmado, SesionPaquetes } from './sesion-paquetes';

/** Prorrogar y dar por vencidas las horas de un paquete ya confirmado. */
@Injectable()
export class PaquetesService {
  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly asiento: AsientoPaqueteService,
    private readonly cuentas: CuentasCobrosService,
    private readonly lectura: PaquetesLectura,
  ) {}

  prorrogar(sesion: SesionPaquetes, id: string, cuerpo: ProrrogarPaqueteDto, solicitud: SolicitudIdempotente) {
    return this.idempotencia.ejecutar('paquete.prorrogar', solicitud, { id, ...cuerpo }, async (manager) => {
      const vence = exigirFecha(cuerpo.vence, 'vence');
      const { alumno } = await this.lectura.uno(manager, id);
      exigirNoSerAlumno(sesion.idPersona, [alumno.id]);
      await bloquearAlumnos(manager, [alumno.id]);
      const paquete = await this.lectura.uno(manager, id);
      exigirConfirmado(paquete);
      if (paquete.estado === 'ANULADO' || paquete.estado === 'AGOTADO') {
        throw conflicto('PAQUETE_CERRADO', `El paquete ${paquete.numero} ya no tiene horas por usar.`);
      }
      if (!paquete.vence) throw conflicto('PAQUETE_CERRADO', `El paquete ${paquete.numero} no vence.`);
      if (vence <= paquete.vence) {
        throw regla('REGLA_NO_CUMPLIDA', 'vence', `La nueva fecha debe ser posterior al ${paquete.vence}.`);
      }
      await manager.query(
        `UPDATE contabilidad.paquete_alumno SET vence = $2, id_usuario_modificacion = $3 WHERE id_paquete_alumno = $1`,
        [id, vence, sesion.idPersona],
      );
      await manager.query(
        `INSERT INTO contabilidad.paquete_movimiento (id_paquete_alumno, tipo, minutos, fecha, motivo, id_usuario)
         VALUES ($1, 'PRORROGA', 0, $2, $3, $4)`,
        [
          id,
          await hoyDe(manager),
          `Del ${paquete.vence} al ${vence}: ${cuerpo.motivo}`.slice(0, 200),
          sesion.idPersona,
        ],
      );
      return this.lectura.conKardex(manager, sesion, id);
    });
  }

  /**
   * Las horas vencidas dejan de poder usarse solas, el día que toca. Que ese dinero pase a ser
   * ingreso lo decide el contador aquí. Lo reservado por una clase sin confirmar no se toca.
   */
  vencer({ idPersona }: SesionPaquetes, cuerpo: VencerPaquetesDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    const ids = [...new Set(cuerpo.paquetes)];
    return this.idempotencia.ejecutar('paquete.vencer', solicitud, cuerpo, async (manager) => {
      // Son varios alumnos: sin el turno se cruzaría con una serie de clases que vuelve.
      await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
      const fecha = await fechaDeDocumento(manager, cuerpo.fecha);
      const alumnos = new Set<string>();
      for (const id of ids) alumnos.add((await this.lectura.uno(manager, id)).alumno.id);
      await bloquearAlumnos(manager, alumnos);
      for (const [index, id] of ids.entries()) {
        try {
          await this.vencerUno(manager, idPersona, id, fecha);
        } catch (error) {
          throw conIndice(error, index);
        }
      }
      await numerarAsientos(manager);
      const paquetes = [];
      for (const id of ids) paquetes.push(await this.lectura.uno(manager, id));
      return { paquetes };
    });
  }

  private async vencerUno(manager: EntityManager, idPersona: string, id: string, fecha: string): Promise<void> {
    const paquete = await this.lectura.uno(manager, id);
    exigirConfirmado(paquete);
    const libres = paquete.minutos - paquete.reservados - paquete.usados - paquete.vencidos;
    if (paquete.estado === 'ANULADO' || !paquete.vence || paquete.vence >= fecha || libres === 0) {
      throw conflicto('PAQUETE_SIN_VENCER', `El paquete ${paquete.numero} no tiene horas vencidas al ${fecha}.`);
    }
    const asentado = paquete.confirmado?.fecha_contable ?? '';
    if (fecha < asentado) {
      throw regla(
        'FECHA_INVALIDA',
        'fecha',
        `El paquete ${paquete.numero} se asentó el ${asentado}: usa esa fecha o una posterior.`,
      );
    }
    await this.exigirClasesCerradas(manager, paquete);
    const [{ valor }] = (await manager.query(
      `SELECT contabilidad.fn_paquete_valor(precio, minutos, reservados + usados + vencidos, valor_usado + valor_reservado, $2)::text AS valor
         FROM contabilidad.paquete_alumno WHERE id_paquete_alumno = $1 FOR UPDATE`,
      [id, libres],
    )) as Array<{ valor: string }>;
    const centavos = aCentavos(valor);
    const idTransaccion = centavos
      ? await this.asiento.crear(manager, idPersona, {
          fecha,
          tipo: 'PAQUETE_VENCIDO',
          glosa: `${paquete.numero} · ${libres} minutos vencidos el ${paquete.vence}`,
          alumno: paquete.alumno.id,
          movimientos: [
            { id_cuenta: await this.cuentas.de(manager, 'PAQUETE', paquete.alumno.id), debe: centavos, haber: 0 },
            { id_cuenta: await this.cuentas.operativa(manager, 'VENCIDO'), debe: 0, haber: centavos },
          ],
        })
      : null;
    await manager.query(
      `INSERT INTO contabilidad.paquete_movimiento (id_paquete_alumno, tipo, minutos, fecha, id_transaccion, id_usuario)
       VALUES ($1, 'VENCIMIENTO', $2, $3, $4, $5)`,
      [id, libres, fecha, idTransaccion, idPersona],
    );
  }

  /** Una clase dada dentro del plazo todavía puede usar sus horas cuando el tutor la cierre. */
  private async exigirClasesCerradas(manager: EntityManager, { id, numero }: { id: string; numero: string }) {
    const clases = (await manager.query(
      `SELECT c.id_cita::text, to_char(c.inicio, 'YYYY-MM-DD') AS fecha, to_char(c.inicio, 'HH24:MI') AS hora, ${nombreDe('q')} AS tutor
         FROM contabilidad.paquete_alumno p JOIN servicios_educativos.cita_estudiante a USING (id_estudiante)
         JOIN servicios_educativos.cita c USING (id_cita) JOIN persona.persona_tutor t USING (id_tutor)
         JOIN persona.persona q ON q.id_persona = t.id_persona
         LEFT JOIN servicios_educativos.clase_por_hora k ON k.id_clase = c.id_clase
        WHERE p.id_paquete_alumno = $1 AND a.estado <> 'RETIRADO' AND c.estado IN ('PROGRAMADA', 'EN_CURSO')
          AND c.estado_registro = 'Activo' AND ${VALE('p', 'COALESCE(k.hora_llegada, c.inicio)::date')}
        ORDER BY c.inicio LIMIT 20`,
      [id],
    )) as Array<{ id_cita: string; fecha: string; hora: string; tutor: string }>;
    if (!clases.length) return;
    const [{ fecha, hora, tutor }] = clases;
    const otras = clases.length > 1 ? ` y ${clases.length - 1} más` : '';
    throw conflicto(
      'CLASE_SIN_CERRAR',
      `${numero} no vence todavía: falta cerrar la clase del ${fecha} a las ${hora} con ${tutor}${otras}. Ciérrala o cancélala primero.`,
      { clases },
    );
  }
}
