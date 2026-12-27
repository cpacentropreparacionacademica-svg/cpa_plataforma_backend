import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { exigirFechaContable } from '../../../common/utils/fecha-negocio.util';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { AnulacionService } from '../../contabilidad/asiento/anulacion.service';
import { AsientoService } from '../../contabilidad/asiento/asiento.service';
import { conDocumento } from '../caja/documento-en-curso';
import { LimiteDeRebaja } from '../caja/limite-de-rebaja';
import type { SesionCobros } from '../caja/sesion-cobros';
import {
  bloquearAlumnos,
  conflicto,
  esSuyo,
  exigirClave,
  exigirId,
  exigirNoSerAlumno,
  falta,
  hoyDe,
  noEncontrado,
  numerarAsientos,
  regla,
  separacion,
  siguienteNumero,
  versionDeFila,
} from '../cobros.comun';
import { CuentasCobrosService } from '../cuentas-cobros.service';
import type { MotivoDto } from '../declaraciones/bandeja.dto';
import { conPartidas } from '../deudas/saldo-a-favor';
import { exigirSinRepetir } from '../posible-repetido';
import type { RebajarDto, RechazarRebajaDto, ResolverRebajaDto, RevisarRebajaDto } from './rebajas.dto';
import { RebajaFila, RebajaLectura, vaConSuCobro } from './rebajas.lectura';

/**
 * Perdonarle a un alumno parte de lo que ya debe. Hasta el límite baja la deuda ya y espera el check;
 * por encima no la baja hasta que otra persona la aprueba.
 */
@Injectable()
export class RebajasService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotencia: IdempotenciaService,
    private readonly lectura: RebajaLectura,
    private readonly limite: LimiteDeRebaja,
    private readonly cuentas: CuentasCobrosService,
    private readonly asientos: AsientoService,
    private readonly anulacion: AnulacionService,
  ) {}

  una(sesion: SesionCobros, id: string) {
    return this.lectura.vista(this.dataSource, sesion, id);
  }

  registrar(sesion: SesionCobros, cuerpo: RebajarDto, solicitud: SolicitudIdempotente) {
    const { idPersona } = sesion;
    return this.ejecutar('registrar', solicitud, cuerpo, async (manager) => {
      const importe = aCentavos(cuerpo.importe);
      if (!importe) throw falta('importe', 'Escribe cuánto se le rebaja.');
      const que = 'Esa deuda ya no está pendiente.';
      const [{ alumno } = { alumno: null }] = (await manager.query(
        `SELECT id_estudiante::text AS alumno FROM contabilidad.partida_abierta
          WHERE id_partida = $1 AND entidad_tipo = 'ESTUDIANTE_CXC' AND importe > 0`,
        [exigirId(cuerpo.id_partida, que)],
      )) as Array<{ alumno: string | null }>;
      if (!alumno) throw noEncontrado(que);
      exigirNoSerAlumno(idPersona, [alumno]);
      await bloquearAlumnos(manager, [alumno]);
      const [{ libre }] = (await manager.query(
        `SELECT GREATEST(saldo - contabilidad.fn_apartado_partida(id_partida), 0)::numeric(12,2)::text AS libre
           FROM contabilidad.partida_abierta WHERE id_partida = $1`,
        [cuerpo.id_partida],
      )) as Array<{ libre: string }>;
      if (importe > aCentavos(libre)) {
        throw regla('PAGO_MAYOR_A_LA_DEUDA', 'importe', `De esa deuda quedan Bs ${libre} por cobrar.`, undefined, {
          saldo: libre,
        });
      }
      const fecha = await hoyDe(manager);
      await exigirSinRepetir(manager, 'REBAJA', cuerpo.es_otra, [cuerpo.id_partida, fecha, aImporte(importe)]);
      const { permitida } = await this.limite.de(manager, cuerpo.id_partida, fecha);
      const sobre = importe > permitida;
      const [{ id }] = (await manager.query(
        `INSERT INTO contabilidad.rebaja_deuda (numero, id_estudiante, id_partida, fecha, importe, motivo, estado, sobre_el_limite, id_usuario_creador)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id_rebaja::text AS id`,
        [
          ...[await siguienteNumero(manager, 'RB', fecha), alumno, cuerpo.id_partida, fecha, aImporte(importe)],
          ...[cuerpo.motivo, sobre ? 'POR_AUTORIZAR' : 'POR_REVISAR', sobre, idPersona],
        ],
      )) as Array<{ id: string }>;
      return this.lectura.vista(manager, sesion, id);
    });
  }

  /** Desde aquí baja la deuda y espera el check, si la deuda todavía alcanza. */
  aprobar(sesion: SesionCobros, id: string, cuerpo: ResolverRebajaDto, solicitud: SolicitudIdempotente) {
    return this.ejecutar('aprobar', solicitud, { id, ...cuerpo }, async (manager) => {
      const fila = await this.tomar(manager, sesion, id, 'POR_AUTORIZAR', cuerpo.version_fila);
      await manager.query(
        `UPDATE contabilidad.rebaja_deuda SET estado = 'POR_REVISAR', autorizada_por = $2, autorizada_en = now(), id_usuario_modificacion = $2
          WHERE id_rebaja = $1`,
        [id, sesion.idPersona],
      );
      await this.tocarCobro(manager, fila, sesion.idPersona);
      return this.lectura.vista(manager, sesion, id);
    });
  }

  rechazar(sesion: SesionCobros, id: string, cuerpo: RechazarRebajaDto, solicitud: SolicitudIdempotente) {
    return this.ejecutar('rechazar', solicitud, { id, ...cuerpo }, async (manager) => {
      const { estado } = await this.lectura.fila(manager, id);
      const fila = await this.tomar(
        manager,
        sesion,
        id,
        estado === 'POR_AUTORIZAR' ? 'POR_AUTORIZAR' : 'POR_REVISAR',
        cuerpo.version_fila,
      );
      if (fila.estado === 'POR_REVISAR') this.exigirSuelta(fila);
      if (!(fila.estado === 'POR_REVISAR' ? sesion.revisa : sesion.autorizaRebajas)) {
        throw separacion('No tienes permiso para rechazar esta rebaja.');
      }
      await manager.query(
        `UPDATE contabilidad.rebaja_deuda SET estado = 'RECHAZADA', resuelta_motivo = $2, id_usuario_modificacion = $3 WHERE id_rebaja = $1`,
        [id, cuerpo.motivo, sesion.idPersona],
      );
      await this.tocarCobro(manager, fila, sesion.idPersona);
      return this.lectura.vista(manager, sesion, id);
    });
  }

  /** El check de una rebaja sola. La que va dentro de un cobro se asienta con él. */
  revisar(sesion: SesionCobros, id: string, cuerpo: RevisarRebajaDto, solicitud: SolicitudIdempotente) {
    const { idPersona } = sesion;
    return this.ejecutar('revisar', solicitud, { id, ...cuerpo }, async (manager) => {
      await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
      const fila = await this.tomar(manager, sesion, id, 'POR_REVISAR', cuerpo.version_fila);
      this.exigirSuelta(fila);
      const fecha = await this.fechaContable(manager, fila, cuerpo.fecha_contable);
      const importe = aCentavos(fila.importe) / 100;
      const descuento = await this.cuentas.operativa(manager, 'DESCUENTO');
      const deuda = await this.cuentas.de(manager, 'CXC_ALUMNO', fila.alumno.id);
      await conDocumento(manager, fila.numero, async () => {
        const { transaccion } = await conPartidas(manager, { cobradas: { [fila.id_partida]: fila.importe } }, () =>
          this.asientos.crear(
            manager,
            {
              tipo_transaccion: 'GENERAL',
              sub_tipo_transaccion: 'REBAJA_DEUDA',
              fecha_transaccion: fecha,
              glosa: `${fila.numero} · Rebaja de ${fila.documento}`.slice(0, 300),
              id_cliente: fila.alumno.id,
            },
            [
              { id_cuenta: descuento, debe: importe, haber: 0 },
              { id_cuenta: deuda, debe: 0, haber: importe },
            ],
            idPersona,
          ),
        );
        await manager.query(
          `UPDATE contabilidad.rebaja_deuda SET estado = 'REVISADA', revisada_por = $2, revisada_en = now(), fecha_contable = $3, id_transaccion = $4,
                  id_usuario_modificacion = $2 WHERE id_rebaja = $1`,
          [id, idPersona, fecha, transaccion.id_transaccion],
        );
      });
      await numerarAsientos(manager);
      return this.lectura.vista(manager, sesion, id);
    });
  }

  anular(sesion: SesionCobros, id: string, cuerpo: MotivoDto, solicitud: SolicitudIdempotente) {
    return this.ejecutar('anular', solicitud, { id, ...cuerpo }, async (manager) => {
      // Revertir un asiento toma el turno de la agenda: va antes que el alumno.
      await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
      const fila = await this.bloquear(manager, id);
      exigirNoSerAlumno(sesion.idPersona, [fila.alumno.id]);
      this.exigirSuelta(fila);
      if (fila.id_asiento && fila.estado === 'REVISADA') {
        if (fila.id_asiento === fila.cobro?.id_asiento) {
          throw conflicto(
            'TRANSICION_NO_PERMITIDA',
            `La rebaja ${fila.numero} se asentó con el cobro ${fila.cobro.numero}: anula ese cobro.`,
          );
        }
        if (!sesion.revierte)
          throw separacion('Esa rebaja ya está en los libros: la anula quien puede revertir asientos.');
        const { motivo, fecha } = cuerpo;
        await this.anulacion.revertirEn(
          manager,
          fila.id_asiento,
          { motivo, fecha_transaccion: fecha ?? undefined },
          sesion.idPersona,
        );
      } else if (fila.estado === 'POR_AUTORIZAR' || fila.estado === 'POR_REVISAR') {
        await this.marcarAnulada(manager, id, cuerpo.motivo, sesion.idPersona);
      } else throw conflicto('TRANSICION_NO_PERMITIDA', `La rebaja ${fila.numero} ya no se puede anular.`);
      return this.lectura.vista(manager, sesion, id);
    });
  }

  // ── Lo que pide el proceso contable ─────────────────────────────────────────────────────

  /** El cobro en que se pidió va antes que el alumno, como en todas partes. */
  private async bloquear(manager: EntityManager, id: string): Promise<RebajaFila> {
    const { cobro } = await this.lectura.fila(manager, id);
    if (cobro) await manager.query(`SELECT 1 FROM contabilidad.cobro_caja WHERE id_cobro = $1 FOR UPDATE`, [cobro.id]);
    await bloquearAlumnos(manager, [(await this.lectura.fila(manager, id)).alumno.id]);
    return this.lectura.fila(manager, id);
  }

  async antesDeRevertir(manager: EntityManager, id: string, idPersona?: string): Promise<void> {
    const { alumno, pedida_por, numero } = await this.bloquear(manager, id);
    exigirNoSerAlumno(idPersona, [alumno.id]);
    if (pedida_por.id === idPersona) throw esSuyo(`Tú pediste la rebaja ${numero}`);
  }

  /** El asiento de su cobro ya no es el que se veía: sube su versión y el check anterior no vale. */
  private async tocarCobro(manager: EntityManager, { cobro }: RebajaFila, idPersona: string): Promise<void> {
    if (!cobro || !vaConSuCobro(cobro)) return;
    await manager.query(`UPDATE contabilidad.cobro_caja SET id_usuario_modificacion = $2 WHERE id_cobro = $1`, [
      cobro.id,
      idPersona,
    ]);
  }

  async marcarAnulada(manager: EntityManager, id: string, motivo: string, idPersona: string): Promise<void> {
    await manager.query(
      `UPDATE contabilidad.rebaja_deuda SET estado = 'ANULADA', resuelta_motivo = left($2, 200), id_usuario_modificacion = $3 WHERE id_rebaja = $1`,
      [id, motivo, idPersona],
    );
  }

  private async tomar(
    manager: EntityManager,
    sesion: SesionCobros,
    id: string,
    estado: RebajaFila['estado'],
    version?: number,
  ): Promise<RebajaFila> {
    const fila = await this.bloquear(manager, id);
    if (version !== undefined && fila.version_fila !== version) {
      throw versionDeFila(await this.lectura.vista(manager, sesion, id));
    }
    if (fila.estado !== estado) {
      const como = estado === 'POR_AUTORIZAR' ? 'por autorizar' : 'por revisar';
      throw conflicto('TRANSICION_NO_PERMITIDA', `La rebaja ${fila.numero} ya no está ${como}.`);
    }
    exigirNoSerAlumno(sesion.idPersona, [fila.alumno.id]);
    if (fila.pedida_por.id === sesion.idPersona) {
      throw separacion('Tú pediste esta rebaja: tiene que resolverla otra persona.');
    }
    return fila;
  }

  private exigirSuelta({ numero, cobro }: RebajaFila): void {
    if (!cobro || !vaConSuCobro(cobro)) return;
    throw conflicto('REBAJA_DE_COBRO', `La rebaja ${numero} se revisa junto con el cobro ${cobro.numero}.`, {
      cobro: cobro.numero,
    });
  }

  private async fechaContable(manager: EntityManager, { fecha }: RebajaFila, pedida?: string | null): Promise<string> {
    if (!pedida) return fecha;
    const contable = exigirFechaContable(pedida, 'fecha_contable');
    if (contable >= fecha && contable <= (await hoyDe(manager))) return contable;
    throw regla('FECHA_INVALIDA', 'fecha_contable', `La fecha contable va del día de la rebaja (${fecha}) a hoy.`);
  }

  private ejecutar<T>(
    operacion: string,
    solicitud: SolicitudIdempotente,
    contenido: unknown,
    trabajo: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    exigirClave(solicitud);
    return this.idempotencia.ejecutar(`rebaja.${operacion}`, solicitud, contenido, trabajo);
  }
}
