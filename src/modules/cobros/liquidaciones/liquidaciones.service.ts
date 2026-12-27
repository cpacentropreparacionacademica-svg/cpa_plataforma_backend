import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { exigirFecha } from '../../../common/utils/fecha-negocio.util';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { AsientoService } from '../../contabilidad/asiento/asiento.service';
import {
  bloquearTutor,
  conflicto,
  exigirClave,
  exigirOtraPersona,
  falta,
  fechaDeDocumento,
  hoyDe,
  numerarAsientos,
  regla,
  siguienteNumero,
  versionDeFila,
} from '../cobros.comun';
import { CuentasCobrosService } from '../cuentas-cobros.service';
import type {
  AprobarLiquidacionDto,
  PagarLiquidacionDto,
  PeriodoLiquidacionDto,
  PrepararLiquidacionDto,
} from './liquidaciones.dto';
import { CursosEnLiquidacion } from './cursos-en-liquidacion';
import { exigirDescuentoPosible } from './descuento-faltantes';
import { ajusteDe, conSigno, incluidas, sumarClases } from './importes';
import { LiquidacionesLectura, LiquidacionFila } from './liquidaciones.lectura';

const MAXIMO_DIAS = 92;

/**
 * Lo que se paga a un tutor por un periodo: preparar (borrador), aprobar (nace la obligación) y
 * pagar. Todo ocurre con el tutor bloqueado: dos personas no liquidan las mismas clases.
 */
@Injectable()
export class LiquidacionesService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotencia: IdempotenciaService,
    private readonly asientos: AsientoService,
    private readonly cuentas: CuentasCobrosService,
    private readonly lectura: LiquidacionesLectura,
    private readonly cursos: CursosEnLiquidacion,
  ) {}

  /** Lo que saldría al preparar, sin guardar nada. */
  async previa(pedido: PeriodoLiquidacionDto) {
    const { desde, hasta } = await this.periodo(this.dataSource.manager, pedido);
    const pendientes = await this.lectura.pendientes(this.dataSource, pedido.id_tutor, desde, hasta);
    const clases = incluidas(pendientes, pedido.incluir_sin_calendario);
    const [aparte, ajustes, sinAsistencia, sinConfirmar, faltantes] = await Promise.all([
      this.cursos.aparte(this.dataSource, pedido.id_tutor, desde, hasta),
      this.cursos.ajustes(this.dataSource, pedido.id_tutor, desde, hasta),
      this.cursos.sinAsistencia(this.dataSource, pedido.id_tutor, desde, hasta),
      this.lectura.sinConfirmar(this.dataSource, pedido.id_tutor, desde, hasta),
      this.lectura.faltantes(this.dataSource, pedido.id_tutor),
    ]);
    return {
      desde,
      hasta,
      subtotal: aImporte(sumarClases(clases)),
      faltantes_pendientes: faltantes,
      clases_sin_confirmar: sinConfirmar,
      /** Clases de curso que ya pasaron y no tienen asistencia: todavía no se sabe si se dictaron. */
      cursos_sin_asistencia: sinAsistencia,
      /** Si hay cursos por pagar, estos ajustes podrían haberlos pagado ya. */
      ajustes_del_periodo: ajustes,
      cursos_pagados_aparte: aparte,
      clases_sin_calendario: pendientes.filter(({ con_calendario }) => !con_calendario).length,
      clases: clases.map(({ con_calendario: _origen, ...clase }) => clase),
    };
  }

  preparar(idPersona: string, cuerpo: PrepararLiquidacionDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    return this.idempotencia.ejecutar('liquidacion.preparar', solicitud, cuerpo, async (manager) => {
      const { desde, hasta } = await this.periodo(manager, cuerpo);
      await this.tomarTutor(manager, idPersona, cuerpo.id_tutor);
      await this.cursos.fijar(manager, cuerpo.id_tutor, desde, hasta);
      const clases = incluidas(
        await this.lectura.pendientes(manager, cuerpo.id_tutor, desde, hasta),
        cuerpo.incluir_sin_calendario,
      );
      if (!clases.length) {
        throw conflicto('SIN_CLASES_POR_PAGAR', 'No hay clases confirmadas por pagar en ese periodo.');
      }
      if (!cuerpo.confirma_ajustes) await this.cursos.exigirSinAjustes(manager, cuerpo.id_tutor, desde, hasta, clases);
      const ajuste = ajusteDe(cuerpo);
      const subtotal = sumarClases(clases);
      if (subtotal + ajuste <= 0) {
        throw regla('REGLA_NO_CUMPLIDA', 'ajuste', `El total quedaría en Bs ${conSigno(subtotal + ajuste)}.`);
      }
      const [{ id }] = (await manager.query(
        `INSERT INTO contabilidad.pago_tutor
           (numero, id_tutor, periodo_inicio, periodo_fin, estado_pago, subtotal, ajustes, motivo_ajuste, total, id_usuario_creador)
         VALUES ($1, $2, $3, $4, 'BORRADOR', $5, $6, $7, $8, $9) RETURNING id_pago_tutor::text AS id`,
        [
          await siguienteNumero(manager, 'LQ', hasta),
          cuerpo.id_tutor,
          desde,
          hasta,
          aImporte(subtotal),
          conSigno(ajuste),
          ajuste ? cuerpo.motivo_ajuste : null,
          aImporte(subtotal + ajuste),
          idPersona,
        ],
      )) as Array<{ id: string }>;
      await manager.query(
        `INSERT INTO contabilidad.pago_tutor_detalle (id_pago_tutor, id_cita, id_clase, id_clase_curso, concepto, segundos, horas_pasadas, tarifa_hora_aplicada, importe)
         SELECT $1, x.id_cita, x.id_clase, x.id_clase_curso, x.concepto, x.segundos, CASE WHEN x.concepto = 'CLASE' THEN NULLIF(round(x.segundos / 3600.0), 0) END,
                x.tarifa_hora, x.importe
           FROM jsonb_to_recordset($2::jsonb) AS x(id_cita bigint, id_clase bigint, id_clase_curso bigint, concepto text, segundos int, tarifa_hora numeric, importe numeric)`,
        [id, JSON.stringify(clases)],
      );
      return this.lectura.una(manager, id);
    });
  }

  /** Aquí nace la obligación: el gasto es del periodo trabajado, se pague cuando se pague. */
  aprobar(idPersona: string, id: string, cuerpo: AprobarLiquidacionDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    return this.idempotencia.ejecutar('liquidacion.aprobar', solicitud, { id, ...cuerpo }, async (manager) => {
      const fila = await this.tomar(manager, idPersona, id, cuerpo.version_fila, 'BORRADOR');
      const hoy = await hoyDe(manager);
      const fecha = await fechaDeDocumento(
        manager,
        cuerpo.fecha ?? (fila.hasta && fila.hasta < hoy ? fila.hasta : hoy),
      );
      if (fecha < fila.desde) {
        throw regla('FECHA_INVALIDA', 'fecha', `No puede ser anterior al inicio del periodo (${fila.desde}).`);
      }
      const total = Number(fila.total);
      const idTransaccion = await this.asentar(manager, idPersona, fila, 'DEVENGO_TUTOR', fecha, 'Clases por pagar', [
        { id_cuenta: await this.cuentas.operativa(manager, 'HONORARIO'), debe: total, haber: 0 },
        { id_cuenta: await this.cuentas.de(manager, 'CXP_TUTOR', fila.tutor.id), debe: 0, haber: total },
      ]);
      await manager.query(
        `UPDATE contabilidad.pago_tutor
            SET estado_pago = 'APROBADO', id_transaccion_devengo = $2, fecha_aprobacion = servicios_educativos.fn_agenda_ahora(),
                id_usuario_aprobacion = $3, id_usuario_modificacion = $3 WHERE id_pago_tutor = $1`,
        [id, idTransaccion, idPersona],
      );
      await numerarAsientos(manager);
      return this.lectura.una(manager, id);
    });
  }

  pagar(idPersona: string, id: string, cuerpo: PagarLiquidacionDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    return this.idempotencia.ejecutar('liquidacion.pagar', solicitud, { id, ...cuerpo }, async (manager) => {
      const fila = await this.tomar(manager, idPersona, id, cuerpo.version_fila, 'APROBADO');
      const fecha = await fechaDeDocumento(manager, cuerpo.fecha);
      const [partida] = (await manager.query(
        `SELECT p.id_partida::text AS id, p.fecha::text, p.saldo::text FROM contabilidad.partida_abierta p
          WHERE p.id_transaccion = $1 AND p.entidad_tipo = 'TUTOR_CXP' AND p.saldo > 0`,
        [fila.id_transaccion_devengo],
      )) as Array<{ id: string; fecha: string; saldo: string }>;
      if (!partida) throw conflicto('SIN_DEUDA', `La liquidación ${fila.numero} ya no tiene saldo por pagar.`);
      if (aCentavos(partida.saldo) !== aCentavos(fila.total)) {
        throw conflicto(
          'DOCUMENTO_CON_COBROS',
          `De la liquidación ${fila.numero} ya se pagó una parte con otro asiento: faltan Bs ${partida.saldo}. Anula primero ese asiento.`,
        );
      }
      if (fecha < partida.fecha) {
        throw regla('FECHA_INVALIDA', 'fecha', `No se puede pagar antes de aprobarla (${partida.fecha}).`);
      }
      const total = aCentavos(fila.total);
      const descuento = aCentavos(cuerpo.descuento_faltantes);
      await exigirDescuentoPosible(manager, fila.tutor.id, { descuento, total, fecha });
      const entregar = total - descuento;
      const referencia = cuerpo.referencia?.trim() || null;
      if (entregar && cuerpo.medio === 'TRANSFERENCIA' && !referencia) {
        throw falta('referencia', 'Escribe el número de la transferencia.');
      }
      const canal = cuerpo.medio === 'EFECTIVO' ? 'CAJA' : 'TRANSFERENCIA';
      const movimientos = [
        { id_cuenta: await this.cuentas.de(manager, 'CXP_TUTOR', fila.tutor.id), debe: total / 100, haber: 0 },
      ];
      if (descuento) {
        const cuenta = await this.cuentas.de(manager, 'CXC_TUTOR', fila.tutor.id);
        movimientos.push({ id_cuenta: cuenta, debe: 0, haber: descuento / 100 });
      }
      if (entregar) {
        const cuenta = await this.cuentas.operativa(manager, canal);
        movimientos.push({ id_cuenta: cuenta, debe: 0, haber: entregar / 100 });
      }
      await manager.query(`SELECT set_config('cpa.partidas', $1, true)`, [
        JSON.stringify({ [partida.id]: fila.total }),
      ]);
      const idTransaccion = await this.asentar(manager, idPersona, fila, 'PAGO_TUTOR', fecha, 'Pago', movimientos);
      await manager.query(`SELECT set_config('cpa.partidas', '', true)`);
      await manager.query(
        `UPDATE contabilidad.pago_tutor
            SET estado_pago = 'PAGADO', id_transaccion_pago = $2, fecha_pago = $3::date, descuento_faltantes = $4, medio_pago = $5,
                referencia_pago = $6, id_usuario_pago = $7, id_usuario_modificacion = $7 WHERE id_pago_tutor = $1`,
        [id, idTransaccion, fecha, aImporte(descuento), entregar ? cuerpo.medio : 'DESCUENTO', referencia, idPersona],
      );
      await numerarAsientos(manager);
      return this.lectura.una(manager, id);
    });
  }

  /** Un borrador se descarta sin asiento: todavía no había ninguno. */
  async descartar(manager: EntityManager, idPersona: string, fila: LiquidacionFila): Promise<void> {
    await this.tomarTutor(manager, idPersona, fila.tutor.id);
    const { estado } = await this.lectura.fila(manager, fila.id);
    if (estado !== fila.estado) throw conflicto('TRANSICION_NO_PERMITIDA', 'Esta liquidación ya cambió.');
    await this.soltarClases(manager, fila.id, idPersona);
  }

  /** Las clases vuelven a estar por pagar y la liquidación queda como constancia. */
  async soltarClases(manager: EntityManager, id: string, idPersona: string): Promise<void> {
    await manager.query(`UPDATE contabilidad.pago_tutor_detalle SET vigente = false WHERE id_pago_tutor = $1`, [id]);
    await manager.query(
      `UPDATE contabilidad.pago_tutor SET estado_pago = 'ANULADO', id_usuario_modificacion = $2, fecha_modificacion = servicios_educativos.fn_agenda_ahora()
        WHERE id_pago_tutor = $1`,
      [id, idPersona],
    );
  }

  private async tomar(
    manager: EntityManager,
    idPersona: string,
    id: string,
    version: number,
    estado: LiquidacionFila['estado'],
  ): Promise<LiquidacionFila> {
    await this.tomarTutor(manager, idPersona, (await this.lectura.fila(manager, id)).tutor.id);
    await manager.query(`SELECT 1 FROM contabilidad.pago_tutor WHERE id_pago_tutor = $1 FOR UPDATE`, [id]);
    const fila = await this.lectura.fila(manager, id);
    if (!fila.numero) {
      throw conflicto('TRANSICION_NO_PERMITIDA', 'Es un pago anterior a las liquidaciones: solo se consulta.');
    }
    if (fila.version_fila !== version) throw versionDeFila(await this.lectura.una(manager, id));
    if (fila.estado !== estado) {
      throw conflicto('TRANSICION_NO_PERMITIDA', `La liquidación ${fila.numero} está en estado ${fila.estado}.`);
    }
    return fila;
  }

  private async tomarTutor(manager: EntityManager, idPersona: string, idTutor: string): Promise<void> {
    await bloquearTutor(manager, idTutor);
    await exigirOtraPersona(manager, idTutor, idPersona, 'Es tu propio pago');
  }

  private async asentar(
    manager: EntityManager,
    idPersona: string,
    fila: LiquidacionFila,
    tipo: string,
    fecha: string,
    que: string,
    movimientos: Array<{ id_cuenta: number; debe: number; haber: number }>,
  ): Promise<string> {
    const { transaccion } = await this.asientos.crear(
      manager,
      {
        tipo_transaccion: 'GENERAL',
        sub_tipo_transaccion: tipo,
        fecha_transaccion: fecha,
        glosa: `${fila.numero} · ${que} · del ${fila.desde} al ${fila.hasta}`,
        id_pago_tutor: fila.id,
      },
      movimientos,
      idPersona,
    );
    return String(transaccion.id_transaccion);
  }

  private async periodo(manager: EntityManager, pedido: PeriodoLiquidacionDto) {
    const desde = exigirFecha(pedido.desde, 'desde');
    const hasta = exigirFecha(pedido.hasta, 'hasta');
    if (hasta < desde) throw regla('FECHA_INVALIDA', 'hasta', 'El periodo termina antes de empezar.');
    if (hasta > (await hoyDe(manager))) throw regla('FECHA_INVALIDA', 'hasta', 'El periodo todavía no termina.');
    if (Date.parse(hasta) - Date.parse(desde) > MAXIMO_DIAS * 86_400_000) {
      throw regla('FECHA_INVALIDA', 'hasta', `Un periodo abarca hasta ${MAXIMO_DIAS} días.`);
    }
    return { desde, hasta };
  }
}
