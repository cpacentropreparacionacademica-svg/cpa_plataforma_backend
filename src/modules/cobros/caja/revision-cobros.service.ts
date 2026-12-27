import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { exigirFechaContable } from '../../../common/utils/fecha-negocio.util';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { AnulacionService, Anulado } from '../../contabilidad/asiento/anulacion.service';
import { VentaProductoRepository } from '../../contabilidad/venta-producto/venta-producto.repository';
import {
  conflicto,
  exigirClave,
  exigirNoSerAlumno,
  falta,
  hoyDe,
  noEncontrado,
  numerarAsientos,
  regla,
  separacion,
  versionDeFila,
} from '../cobros.comun';
import type { MotivoDto } from '../declaraciones/bandeja.dto';
import { deshacerEnCaja } from '../paquetes/caja-paquetes';
import { soltarQr } from '../pagos-qr/reparto-qr';
import { CobroAsientoService, deudasDe } from './cobro-asiento.service';
import type { AnularCobroPropioDto, ObservarCobroDto, RevisarCobroDto } from './cobro.dto';
import { CobroEscritura } from './cobro.escritura';
import { CobroFila, CobroLectura } from './cobro.lectura';
import { conDocumento } from './documento-en-curso';
import type { SesionCobros } from './sesion-cobros';

/** El check: lo que se cobró pasa a los libros de una vez, o vuelve a quien cobró. */
@Injectable()
export class RevisionCobrosService {
  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly lectura: CobroLectura,
    private readonly escritura: CobroEscritura,
    private readonly asiento: CobroAsientoService,
    private readonly inventario: VentaProductoRepository,
    private readonly anulacion: AnulacionService,
  ) {}

  revisar(sesion: SesionCobros, id: string, cuerpo: RevisarCobroDto, solicitud: SolicitudIdempotente) {
    return this.ejecutar('revisar', solicitud, { id, ...cuerpo }, async (manager) => {
      const fila = await this.tomar(manager, sesion, id, cuerpo.version_fila);
      const recibido = this.recibido(fila, cuerpo);
      const fecha = await this.fechaContable(manager, fila, cuerpo.fecha_contable);
      const { idPersona } = sesion;
      const productos = await this.productos(manager, fila);
      const rebajas = fila.rebajas.filter(({ estado }) => estado === 'POR_REVISAR');
      const rebajado = (partida: string | null) =>
        rebajas
          .filter(({ id_partida }) => id_partida === partida)
          .reduce((s, { importe }) => s + aCentavos(importe), 0);
      const renglones = fila.renglones.map(({ tipo, importe, debe, id_partida }) => ({
        ...{ tipo, id_partida, importe: aCentavos(importe), debe: aCentavos(debe) },
        rebajado: id_partida ? rebajado(id_partida) : 0,
      }));
      await conDocumento(manager, fila.numero, async () => {
        const idTransaccion = await this.asiento.crear(
          manager,
          {
            ...{
              alumno: fila.alumno?.id ?? null,
              recibido,
              efectivo: aCentavos(fila.efectivo),
              qr: aCentavos(fila.qr),
            },
            ...{ aFavor: aCentavos(fila.saldo_a_favor), queda: aCentavos(fila.queda_a_favor) },
            rebajas: rebajas.reduce((suma, { importe }) => suma + aCentavos(importe), 0),
            ...{ renglones, productos, deudas: deudasDe(renglones) },
          },
          { numero: fila.numero, fecha, idPersona },
        );
        for (const { id_paquete_alumno } of fila.renglones) {
          if (!id_paquete_alumno) continue;
          await this.escritura.kardex(
            manager,
            id_paquete_alumno,
            'CONFIRMACION',
            fecha,
            idPersona,
            null,
            idTransaccion,
          );
        }
        await manager.query(
          `UPDATE contabilidad.rebaja_deuda SET estado = 'REVISADA', revisada_por = $2, revisada_en = now(), fecha_contable = $3, id_transaccion = $4,
                  id_usuario_modificacion = $2 WHERE id_rebaja = ANY ($1::bigint[])`,
          [rebajas.map((rebaja) => rebaja.id), idPersona, fecha, idTransaccion],
        );
        await manager.query(
          `UPDATE contabilidad.cobro_caja SET estado = 'REVISADO', revisado_por = $2, revisado_en = now(), fecha_contable = $3, efectivo_recibido = $4,
                  motivo_diferencia = $5, id_transaccion = $6, id_usuario_modificacion = $2 WHERE id_cobro = $1`,
          [id, idPersona, fecha, aImporte(recibido), cuerpo.motivo_diferencia?.trim() || null, idTransaccion],
        );
      });
      await numerarAsientos(manager);
      return this.lectura.recibo(manager, sesion, id);
    });
  }

  /** Vuelve a quien cobró. Lo apartado sigue apartado. */
  observar(sesion: SesionCobros, id: string, cuerpo: ObservarCobroDto, solicitud: SolicitudIdempotente) {
    return this.ejecutar('observar', solicitud, { id, ...cuerpo }, async (manager) => {
      const fila = await this.tomar(manager, sesion, id, cuerpo.version_fila);
      // Un mes no se cierra con cobros observados: en uno ya cerrado no puede aparecer otro.
      await manager.query(`SELECT contabilidad.fn_exigir_periodo_abierto($1::date)`, [fila.fecha]);
      const hoy = await hoyDe(manager);
      await conDocumento(manager, fila.numero, async () => {
        for (const { id_paquete_alumno } of fila.renglones) {
          if (!id_paquete_alumno) continue;
          await this.escritura.kardex(manager, id_paquete_alumno, 'OBSERVACION', hoy, sesion.idPersona, cuerpo.motivo);
        }
        await manager.query(
          `UPDATE contabilidad.cobro_caja SET estado = 'OBSERVADO', motivo_observado = $2, id_usuario_modificacion = $3 WHERE id_cobro = $1`,
          [id, cuerpo.motivo, sesion.idPersona],
        );
      });
      return this.lectura.recibo(manager, sesion, id);
    });
  }

  /** Quien cobró se equivocó: solo lo suyo y antes del check. */
  anularPropio(sesion: SesionCobros, id: string, cuerpo: AnularCobroPropioDto, solicitud: SolicitudIdempotente) {
    return this.ejecutar('anular-propio', solicitud, { id, ...cuerpo }, async (manager) => {
      if ((await this.lectura.fila(manager, id)).cobrado_por.id !== sesion.idPersona) {
        throw noEncontrado('No se encontró el cobro.');
      }
      const fila = await this.escritura.bloquear(manager, id);
      if (fila.version_fila !== cuerpo.version_fila) {
        throw versionDeFila(await this.lectura.recibo(manager, sesion, id));
      }
      await this.anularSinCheck(manager, sesion.idPersona, fila, cuerpo.motivo);
      return this.lectura.recibo(manager, sesion, id);
    });
  }

  /** Con el check dado, revierte su asiento y con él todo lo demás. */
  anular(sesion: SesionCobros, id: string, cuerpo: MotivoDto, solicitud: SolicitudIdempotente) {
    return this.ejecutar('anular', solicitud, { id, ...cuerpo }, async (manager) => {
      const fila = await this.escritura.bloquear(manager, id);
      if (fila.alumno) exigirNoSerAlumno(sesion.idPersona, [fila.alumno.id]);
      if (fila.estado !== 'REVISADO') await this.anularSinCheck(manager, sesion.idPersona, fila, cuerpo.motivo);
      else {
        if (!sesion.revierte)
          throw separacion('Ese cobro ya está en los libros: lo anula quien puede revertir asientos.');
        const { motivo, fecha } = cuerpo;
        await this.anulacion.revertirEn(
          manager,
          String(fila.id_asiento),
          { motivo, fecha_transaccion: fecha ?? undefined },
          sesion.idPersona,
        );
      }
      return this.lectura.recibo(manager, sesion, id);
    });
  }

  private async anularSinCheck(manager: EntityManager, idPersona: string, fila: CobroFila, motivo: string) {
    if (fila.estado !== 'POR_REVISAR' && fila.estado !== 'OBSERVADO') {
      const como = fila.estado === 'REVISADO' ? 'ya tiene el check de contabilidad' : 'ya está anulado';
      throw conflicto('TRANSICION_NO_PERMITIDA', `El cobro ${fila.numero} ${como}.`);
    }
    await this.deshacer(manager, fila, { idReversion: null, fecha: await hoyDe(manager), motivo, idPersona });
  }

  // ── Lo que pide el proceso contable al revertir el asiento ──────────────────────────────

  /** Con el turno de la agenda tomado. */
  async antesDeRevertir(manager: EntityManager, id: string, idPersona?: string): Promise<void> {
    const fila = await this.escritura.bloquear(manager, id);
    if (fila.alumno) exigirNoSerAlumno(idPersona, [fila.alumno.id]);
    const usado = (await this.escritura.paquetes(manager, id)).find(({ tomados }) => tomados > 0);
    if (!usado) return;
    throw conflicto(
      'PAQUETE_USADO',
      `El paquete ${usado.numero} de este cobro tiene horas usadas, reservadas o vencidas. Anula primero esos documentos.`,
    );
  }

  async alRevertir(manager: EntityManager, id: string, anulado: Anulado): Promise<void> {
    await this.deshacer(manager, await this.lectura.fila(manager, id), anulado);
  }

  /** Paquetes, rebajas, caja y QR vuelven atrás; las deudas, el saldo y las existencias se sueltan solos. */
  private async deshacer(
    manager: EntityManager,
    fila: CobroFila,
    { idReversion, fecha, motivo, idPersona }: Omit<Anulado, 'idReversion'> & { idReversion: string | null },
  ): Promise<void> {
    await conDocumento(manager, fila.numero, async () => {
      for (const paquete of await this.escritura.paquetes(manager, fila.id)) {
        await this.escritura.anularPaquete(manager, paquete, fecha, idPersona, motivo, idReversion);
      }
      await this.escritura.anularRebajas(manager, await this.rebajasQueCaen(manager, fila), motivo, idPersona);
      await manager.query(
        `UPDATE contabilidad.cobro_caja SET estado = 'ANULADO', motivo_observado = NULL, motivo_anulacion = left($2, 200), id_usuario_modificacion = $3
          WHERE id_cobro = $1`,
        [fila.id, motivo, idPersona],
      );
      await deshacerEnCaja(manager, fila.id, fecha, idPersona, 'id_cobro');
      await soltarQr(manager, [fila.numero]);
    });
  }

  /** Las que se asentaron con este cobro y las que todavía no se asentaron. Una con su propio asiento sigue. */
  private async rebajasQueCaen(manager: EntityManager, { id, id_asiento }: CobroFila): Promise<Array<{ id: string }>> {
    return (await manager.query(
      `SELECT id_rebaja::text AS id FROM contabilidad.rebaja_deuda
        WHERE id_cobro = $1 AND (estado IN ('POR_AUTORIZAR', 'POR_REVISAR') OR (estado = 'REVISADA' AND id_transaccion = $2::bigint))`,
      [id, id_asiento],
    )) as Array<{ id: string }>;
  }

  /** El cobro bloqueado, en la versión que se veía, por revisar y de otra persona. */
  private async tomar(manager: EntityManager, sesion: SesionCobros, id: string, version?: number): Promise<CobroFila> {
    const fila = await this.escritura.bloquear(manager, id);
    if (version !== undefined && fila.version_fila !== version) {
      throw versionDeFila(await this.lectura.recibo(manager, sesion, id));
    }
    if (fila.estado !== 'POR_REVISAR') {
      throw conflicto('TRANSICION_NO_PERMITIDA', `El cobro ${fila.numero} no está por revisar.`);
    }
    if (fila.alumno) exigirNoSerAlumno(sesion.idPersona, [fila.alumno.id]);
    if (fila.cobradores.includes(sesion.idPersona)) {
      throw separacion('Tú cobraste esto: el check tiene que darlo otra persona.');
    }
    return fila;
  }

  /** Si llegó menos, falta dinero: eso no se asienta, vuelve a quien cobró. */
  private recibido({ efectivo, numero }: CobroFila, cuerpo: RevisarCobroDto): number {
    const [dicho, recibido] = [aCentavos(efectivo), aCentavos(cuerpo.efectivo_recibido ?? efectivo)];
    if (recibido < dicho) {
      throw regla(
        'IMPORTE_NO_COINCIDE',
        'efectivo_recibido',
        `En ${numero} se cobraron Bs ${efectivo} en efectivo y llegaron Bs ${aImporte(recibido)}. Obsérvalo para que se corrija.`,
      );
    }
    if (recibido > dicho && !cuerpo.motivo_diferencia?.trim()) {
      throw falta('motivo_diferencia', `Sobran Bs ${aImporte(recibido - dicho)} en efectivo: escribe por qué.`);
    }
    if (recibido === dicho && cuerpo.motivo_diferencia?.trim()) {
      throw regla('REGLA_NO_CUMPLIDA', 'motivo_diferencia', 'El efectivo coincide: no hay diferencia que explicar.');
    }
    return recibido;
  }

  private async fechaContable(manager: EntityManager, { fecha }: CobroFila, pedida?: string | null): Promise<string> {
    if (!pedida) return fecha;
    const contable = exigirFechaContable(pedida, 'fecha_contable');
    if (contable >= fecha && contable <= (await hoyDe(manager))) return contable;
    throw regla('FECHA_INVALIDA', 'fecha_contable', `La fecha contable va del día del cobro (${fecha}) a hoy.`);
  }

  private async productos(manager: EntityManager, { renglones }: CobroFila) {
    const vendidos = renglones.filter(({ id_bien }) => id_bien);
    if (!vendidos.length) return [];
    const bienes = await this.inventario.cargarBienes(manager, [...new Set(vendidos.map((r) => Number(r.id_bien)))]);
    return vendidos.flatMap(({ id_bien, cantidad, precio, importe }) => {
      const bien = bienes.get(Number(id_bien));
      // Lo apartado incluye lo de este cobro: aquí se entrega.
      if (!bien || !cantidad) return [];
      return [
        { bien: { ...bien, cantidadApartada: 0 }, cantidad, precio: aCentavos(precio), importe: aCentavos(importe) },
      ];
    });
  }

  private ejecutar<T>(
    operacion: string,
    solicitud: SolicitudIdempotente,
    contenido: unknown,
    trabajo: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    exigirClave(solicitud);
    return this.idempotencia.ejecutar(`cobro.${operacion}`, solicitud, contenido, async (manager) => {
      await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
      return trabajo(manager);
    });
  }
}
