import { Injectable, OnModuleInit } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../common/idempotencia/idempotencia.service';
import { EstadoCitaService } from '../agenda/servicios/estado-cita.service';
import { AnulacionService, Anulado, GanchoAnulacion } from '../contabilidad/asiento/anulacion.service';
import {
  bloquearAlumnos,
  bloquearTutor,
  conflicto,
  exigirClave,
  exigirNoSerAlumno,
  exigirOtraPersona,
  hoyDe,
} from './cobros.comun';
import { RevisionCobrosService } from './caja/revision-cobros.service';
import { CastigosService } from './castigos/castigos.service';
import type { MotivoDto } from './declaraciones/bandeja.dto';
import { RESPALDO_AL_ANULAR } from './deudas/saldo-respaldado';
import { citaDe, exigirQueSeCorrija } from './declaraciones/confirmacion.reglas';
import { DeclaracionesLectura } from './declaraciones/declaraciones.lectura';
import { DeudasLectura } from './deudas/deudas.lectura';
import { DevolucionesService } from './deudas/devoluciones.service';
import { documentoDelAsiento } from './documento-del-asiento';
import { HorasAFavorService } from './horas-a-favor/horas-a-favor.service';
import { HORAS_CON_RESPALDO } from './horas-a-favor/respaldo';
import { LiquidacionesLectura } from './liquidaciones/liquidaciones.lectura';
import { LiquidacionesService } from './liquidaciones/liquidaciones.service';
import { soltarQrAnulado } from './pagos-qr/qr-a-favor';
import { deshacerEnCaja } from './paquetes/caja-paquetes';
import { PaquetesLectura } from './paquetes/paquetes.lectura';
import { ReservasService } from './paquetes/reservas.service';
import { RevisionPaquetesService } from './paquetes/revision-paquetes.service';
import type { AnularDto, AnularReciboDto } from './paquetes/salida-de-caja';
import { exigirSinCobro, SesionPaquetes, sinConfirmar } from './paquetes/sesion-paquetes';
import { RebajasService } from './rebajas/rebajas.service';

/**
 * Deshacer un cobro es revertir su asiento. Da igual desde dónde se pida (la bandeja, el libro
 * diario o la venta): el proceso contable avisa aquí y se restituye todo lo demás.
 */
@Injectable()
export class ReversionService implements OnModuleInit, GanchoAnulacion {
  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly anulacion: AnulacionService,
    private readonly declaraciones: DeclaracionesLectura,
    private readonly paquetes: PaquetesLectura,
    private readonly deudas: DeudasLectura,
    private readonly devoluciones: DevolucionesService,
    private readonly liquidaciones: LiquidacionesLectura,
    private readonly procesoLiquidacion: LiquidacionesService,
    private readonly revisionPaquetes: RevisionPaquetesService,
    private readonly reservas: ReservasService,
    private readonly citas: EstadoCitaService,
    private readonly cobros: RevisionCobrosService,
    private readonly rebajas: RebajasService,
    private readonly castigos: CastigosService,
    private readonly horas: HorasAFavorService,
  ) {}

  onModuleInit(): void {
    [this, RESPALDO_AL_ANULAR, HORAS_CON_RESPALDO].forEach((gancho) => this.anulacion.alAnular(gancho));
  }

  /** Devuelve a la bandeja una declaración confirmada, tenga asiento o no. */
  devolverDeclaracion(idPersona: string, id: string, cuerpo: MotivoDto, solicitud: SolicitudIdempotente) {
    return this.ejecutar('declaracion.devolver', id, cuerpo, solicitud, async (manager) => {
      await this.devolverEn(manager, idPersona, id, cuerpo);
      return this.declaraciones.una(manager, { idPersona, confirma: true }, id);
    });
  }

  /** Dentro de otra transacción: anular una matrícula deshace también su cobro. */
  async devolverEn(manager: EntityManager, idPersona: string, id: string, cuerpo: MotivoDto): Promise<void> {
    await this.bloquearDeclaracion(manager, id, idPersona);
    const fila = await this.declaraciones.fila(manager, id);
    if (fila.estado !== 'CONFIRMADA') {
      throw conflicto('TRANSICION_NO_PERMITIDA', `La declaración ${fila.numero} no está confirmada.`);
    }
    if (fila.id_transaccion) await this.revertir(manager, fila.id_transaccion, idPersona, cuerpo);
    else {
      await this.exigirSinLiquidar(manager, fila.id_cita, fila.numero);
      await this.devolver(manager, id, {
        idReversion: null,
        fecha: await hoyDe(manager),
        motivo: cuerpo.motivo,
        idPersona,
      });
    }
  }

  /** Antes de confirmarse no hay asiento que revertir: se deshace la venta. */
  anularPaquete(sesion: SesionPaquetes, id: string, cuerpo: AnularDto, solicitud: SolicitudIdempotente) {
    const { idPersona } = sesion;
    return this.ejecutar('paquete.anular', id, cuerpo, solicitud, async (manager) => {
      await this.bloquearAlumnoAjeno(manager, (await this.paquetes.uno(manager, id)).alumno.id, idPersona);
      const fila = await this.paquetes.uno(manager, id);
      exigirSinCobro(fila);
      if (fila.id_asiento) await this.revertir(manager, fila.id_asiento, idPersona, cuerpo);
      else if (sinConfirmar(fila)) await this.revisionPaquetes.anularSinConfirmar(manager, idPersona, id, cuerpo);
      else throw conflicto('TRANSICION_NO_PERMITIDA', `El paquete ${fila.numero} ya está anulado.`);
      return this.paquetes.conKardex(manager, sesion, id);
    });
  }

  anularRecibo(idPersona: string, id: string, cuerpo: AnularReciboDto, solicitud: SolicitudIdempotente) {
    return this.ejecutar('recibo.anular', id, cuerpo, solicitud, async (manager) => {
      await this.revertir(manager, (await this.deudas.recibo(manager, id)).id_asiento, idPersona, cuerpo);
      return this.deudas.recibo(manager, id);
    });
  }

  anularDevolucion(idPersona: string, id: string, cuerpo: MotivoDto, solicitud: SolicitudIdempotente) {
    return this.ejecutar('devolucion.anular', id, cuerpo, solicitud, async (manager) => {
      await this.revertir(manager, (await this.devoluciones.una(manager, id)).id_asiento, idPersona, cuerpo);
      return this.devoluciones.una(manager, id);
    });
  }

  /** Un paso por vez: lo pagado vuelve a aprobado, y lo aprobado o en borrador queda anulado. */
  anularLiquidacion(idPersona: string, id: string, cuerpo: MotivoDto, solicitud: SolicitudIdempotente) {
    return this.ejecutar('liquidacion.anular', id, cuerpo, solicitud, async (manager) => {
      const fila = await this.liquidaciones.fila(manager, id);
      const asiento = {
        PAGADO: fila.id_transaccion_pago,
        APROBADO: fila.id_transaccion_devengo,
        BORRADOR: null,
        ANULADO: null,
      }[fila.estado];
      if (asiento) await this.revertir(manager, asiento, idPersona, cuerpo);
      // Un pago anterior a las liquidaciones no tiene asientos: se descarta igual que un borrador.
      else if (fila.estado === 'BORRADOR' || (fila.estado === 'APROBADO' && !fila.numero))
        await this.procesoLiquidacion.descartar(manager, idPersona, fila);
      else throw conflicto('TRANSICION_NO_PERMITIDA', 'Esta liquidación no se puede anular.');
      return this.liquidaciones.una(manager, id);
    });
  }

  // ── Lo que pide el proceso contable ─────────────────────────────────────────────────────

  /** Antes de tocar el asiento: los bloqueos, en el orden de siempre, y lo que lo impide. */
  async antes(manager: EntityManager, idTransaccion: string, idPersona?: string): Promise<void> {
    const documento = await documentoDelAsiento(manager, idTransaccion);
    if (!documento) return;
    // Revertir cualquier asiento toma el turno de la agenda: si no va primero, se cruza con quien confirma una clase.
    await this.tomarTurno(manager);
    const { tipo, id, numero } = documento;
    if (tipo === 'COBRO') await this.cobros.antesDeRevertir(manager, id, idPersona);
    else if (tipo === 'CASTIGO') await this.castigos.antesDeRevertir(manager, id, idPersona);
    else if (tipo === 'REBAJA') await this.rebajas.antesDeRevertir(manager, id, idPersona);
    else if (tipo === 'HORAS_A_FAVOR') await this.horas.antesDeRevertir(manager, id, idPersona);
    else if (tipo === 'DECLARACION') {
      await this.bloquearDeclaracion(manager, id, idPersona);
      await this.exigirSinLiquidar(manager, (await this.declaraciones.fila(manager, id)).id_cita, numero);
    } else if (tipo === 'PAQUETE' || tipo === 'VENCIMIENTO') {
      await this.bloquearAlumnoAjeno(manager, (await this.paquetes.uno(manager, id)).alumno.id, idPersona);
      const { reservados, usados, vencidos } = await this.paquetes.uno(manager, id);
      if (tipo === 'PAQUETE' && reservados + usados + vencidos > 0) {
        throw conflicto(
          'PAQUETE_USADO',
          `El paquete ${numero} tiene horas usadas, reservadas o vencidas. Anula primero esos documentos.`,
        );
      }
    } else if (tipo === 'DEVOLUCION') {
      await this.bloquearAlumnoAjeno(manager, (await this.devoluciones.una(manager, id)).alumno.id, idPersona);
    } else if (tipo === 'RECIBO') {
      const { de, titular } = (await this.deudas.recibo(manager, id)) as unknown as {
        de: string;
        titular: { id: string };
      };
      if (de === 'ALUMNO') await this.bloquearAlumnoAjeno(manager, titular.id, idPersona);
      else await this.bloquearAjeno(manager, titular.id, idPersona);
    } else {
      await this.bloquearAjeno(manager, (await this.liquidaciones.fila(manager, id)).tutor.id, idPersona);
      const { estado } = await this.liquidaciones.fila(manager, id);
      if (tipo === 'DEVENGO' && estado === 'PAGADO') {
        throw conflicto('LIQUIDACION_PAGADA', `La liquidación ${numero} ya se pagó. Anula primero su pago.`);
      }
    }
  }

  async despues(manager: EntityManager, idTransaccion: string, anulado: Anulado): Promise<void> {
    const documento = await documentoDelAsiento(manager, idTransaccion);
    // Al anular una devolución, el mayor repone el saldo: no hay nada más que restituir.
    if (!documento || documento.tipo === 'DEVOLUCION') return;
    const { tipo, id, numero } = documento;
    if (tipo === 'COBRO') await this.cobros.alRevertir(manager, id, anulado);
    else if (tipo === 'REBAJA') await this.rebajas.marcarAnulada(manager, id, anulado.motivo, anulado.idPersona);
    else if (tipo === 'CASTIGO') await this.castigos.marcarAnulado(manager, id, anulado.motivo, anulado.idPersona);
    else if (tipo === 'HORAS_A_FAVOR') await this.horas.alRevertir(manager, id, anulado);
    else if (tipo === 'DECLARACION') await this.devolver(manager, id, anulado);
    else if (tipo === 'PAQUETE') {
      await deshacerEnCaja(manager, id, anulado);
      await this.kardex(manager, id, 'ANULACION', idTransaccion, anulado);
      await soltarQrAnulado(manager, numero, anulado.idPersona, anulado.salida);
    } else if (tipo === 'VENCIMIENTO') await this.kardex(manager, id, 'REACTIVACION', idTransaccion, anulado);
    else if (tipo === 'RECIBO') await soltarQrAnulado(manager, numero, anulado.idPersona, anulado.salida);
    else if (tipo === 'DEVENGO') await this.procesoLiquidacion.soltarClases(manager, id, anulado.idPersona);
    else {
      await manager.query(
        `UPDATE contabilidad.pago_tutor
            SET estado_pago = 'APROBADO', id_transaccion_pago = NULL, fecha_pago = NULL, descuento_faltantes = 0, medio_pago = NULL,
                referencia_pago = NULL, id_usuario_pago = NULL, id_usuario_modificacion = $2 WHERE id_pago_tutor = $1`,
        [id, anulado.idPersona],
      );
    }
  }

  /** El tutor también: mientras se prepara su liquidación, ninguna de sus clases deja de estar confirmada. */
  private async bloquearDeclaracion(manager: EntityManager, id: string, idPersona?: string): Promise<void> {
    const fila = await this.declaraciones.fila(manager, id);
    const ids = fila.alumnos.map((alumno) => alumno.id);
    await manager.query(`SELECT 1 FROM contabilidad.declaracion_cobro WHERE id_declaracion = $1 FOR UPDATE`, [id]);
    exigirNoSerAlumno(idPersona, ids);
    await bloquearAlumnos(manager, ids);
    if (fila.tutor) await this.bloquearAjeno(manager, fila.tutor.id, idPersona);
    await exigirQueSeCorrija(manager, fila);
  }

  private async bloquearAlumnoAjeno(manager: EntityManager, idAlumno: string, idPersona?: string): Promise<void> {
    exigirNoSerAlumno(idPersona, [idAlumno]);
    await bloquearAlumnos(manager, [idAlumno]);
  }

  private async bloquearAjeno(manager: EntityManager, idTutor: string, idPersona?: string): Promise<void> {
    await bloquearTutor(manager, idTutor);
    await exigirOtraPersona(manager, idTutor, idPersona, 'Es tu propio pago o tu propia clase');
  }

  /** Todo vuelve a como estaba antes de confirmar: horas reservadas, clase por confirmar y sin contar. */
  private async devolver(
    manager: EntityManager,
    id: string,
    { idReversion, fecha, motivo, idPersona }: Omit<Anulado, 'idReversion'> & { idReversion: string | null },
  ): Promise<void> {
    const cita = citaDe(await this.declaraciones.fila(manager, id));
    await this.reservas.devolver(manager, { id, fecha, idPersona }, idReversion);
    if (cita) await this.citas.devolver(manager, cita, idPersona);
    await manager.query(`SELECT set_config('cpa.motivo', $1, true)`, [motivo]);
    await manager.query(
      `UPDATE contabilidad.declaracion_cobro
          SET estado = 'POR_CONFIRMAR', efectivo_recibido = NULL, qr_recibido = NULL, contada_por = NULL, motivo_diferencia = NULL,
              confirmada_por = NULL, confirmada_en = NULL, fecha_contable = NULL, id_transaccion = NULL, id_usuario_modificacion = $2
        WHERE id_declaracion = $1`,
      [id, idPersona],
    );
  }

  private async kardex(manager: EntityManager, id: string, tipo: string, idTransaccion: string, anulado: Anulado) {
    await manager.query(
      `INSERT INTO contabilidad.paquete_movimiento (id_paquete_alumno, tipo, minutos, valor, fecha, id_transaccion, motivo, id_usuario)
       SELECT id_paquete_alumno, $2::text, SUM(minutos), SUM(valor), $3, $4, left($5, 200), $6 FROM contabilidad.paquete_movimiento
        WHERE id_paquete_alumno = $1 AND CASE $2::text WHEN 'ANULACION' THEN tipo = 'COMPRA' ELSE id_transaccion = $7 END GROUP BY 1`,
      [id, tipo, anulado.fecha, anulado.idReversion, anulado.motivo, anulado.idPersona, idTransaccion],
    );
  }

  private async exigirSinLiquidar(manager: EntityManager, idCita: string | null, numero: string): Promise<void> {
    if (!idCita) return;
    const [liquidacion] = (await manager.query(
      `SELECT p.numero FROM contabilidad.pago_tutor_detalle d JOIN contabilidad.pago_tutor p USING (id_pago_tutor)
        WHERE d.id_cita = $1 AND d.vigente`,
      [idCita],
    )) as Array<{ numero: string }>;
    if (!liquidacion) return;
    throw conflicto(
      'CLASE_EN_PLANILLA',
      `La clase de ${numero} está en la liquidación ${liquidacion.numero} del tutor. Anula primero esa liquidación.`,
    );
  }

  private revertir(
    manager: EntityManager,
    idAsiento: string,
    idPersona: string,
    { motivo, fecha, ...salida }: AnularDto,
  ) {
    const cuerpo = { motivo, fecha_transaccion: fecha ?? undefined, ...salida };
    return this.anulacion.revertirEn(manager, idAsiento, cuerpo, idPersona);
  }

  private ejecutar<T>(
    operacion: string,
    id: string,
    cuerpo: MotivoDto,
    solicitud: SolicitudIdempotente,
    trabajo: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    exigirClave(solicitud);
    return this.idempotencia.ejecutar(operacion, solicitud, { id, ...cuerpo }, async (manager) => {
      await this.tomarTurno(manager);
      return trabajo(manager);
    });
  }

  private async tomarTurno(manager: EntityManager): Promise<void> {
    await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
  }
}
