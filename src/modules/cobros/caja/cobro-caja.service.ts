import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import {
  bloquearAlumnos,
  conflicto,
  exigirClave,
  exigirNoSerAlumno,
  falta,
  fechaDeDocumento,
  hoyDe,
  noEncontrado,
  regla,
  siguienteNumero,
  versionDeFila,
} from '../cobros.comun';
import { exigirSaldoAFavor } from '../deudas/saldo-a-favor';
import { conRespaldo } from '../deudas/saldo-respaldado';
import { cuadrarPago, Pago, repartirDebe } from '../dominio/pago-de-cobro';
import { asignarQr } from '../pagos-qr/reparto-qr';
import { cobrarCobroEnCaja, corregirEnCaja, tiendaDeQuienVende } from '../paquetes/caja-paquetes';
import { exigirSinRepetir } from '../posible-repetido';
import { exigirPoderCargar } from './cargo';
import { CobroAsientoService, deudasDe } from './cobro-asiento.service';
import type { CobroCajaDto, CorregirCobroDto } from './cobro.dto';
import { CobroEscritura } from './cobro.escritura';
import { CobroFila, CobroLectura } from './cobro.lectura';
import { conCobroDeEsaClave, REGISTRAR } from './cobro-de-la-clave';
import { CobroRenglonesService, PaqueteDelCobro, Renglon } from './cobro-renglones.service';
import { conDocumento } from './documento-en-curso';
import { EN_CAJA } from './para-cobrar.lectura';
import type { SesionCobros } from './sesion-cobros';

interface Resuelto {
  renglones: Renglon[];
  pago: Pago;
  total: number;
}

/**
 * Cobrar en ventanilla. No se asienta nada: lo cobrado queda apartado hasta el check de contabilidad.
 *
 * Orden de los bloqueos, siempre el mismo: turno de la agenda, el cobro, el alumno, los productos por id,
 * el periodo, las series de números, los pagos por QR.
 */
@Injectable()
export class CobroCajaService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly idempotencia: IdempotenciaService,
    private readonly lectura: CobroLectura,
    private readonly escritura: CobroEscritura,
    private readonly renglones: CobroRenglonesService,
    private readonly asiento: CobroAsientoService,
  ) {}

  /** Lo que pasaría, comprobado igual que al cobrar y sin escribir nada. */
  previa(sesion: SesionCobros, cuerpo: CobroCajaDto) {
    return this.dataSource.transaction('REPEATABLE READ', async (manager) => {
      await manager.query('SET TRANSACTION READ ONLY');
      exigirPoderCargar(sesion, cuerpo.renglones);
      const alumno = cuerpo.id_estudiante ?? null;
      if (alumno) await this.exigirAlumno(manager, sesion, alumno, cuerpo);
      const fecha = await this.fecha(manager, sesion, cuerpo);
      const { renglones, pago, total } = await this.resolver(manager, cuerpo, { alumno, fecha, soloLeer: true });
      const { recibidos, porAutorizar } = this.repartir(renglones);
      const asiento =
        sesion.revisa && !pago.faltan
          ? await this.asiento.propuesta(
              manager,
              {
                ...{ alumno, recibido: pago.efectivo, efectivo: pago.efectivo, qr: pago.qr, aFavor: pago.aFavor },
                ...{ queda: pago.queda, rebajas: recibidos.reduce((suma, { rebajado }) => suma + rebajado, 0) },
                renglones,
                productos: renglones.flatMap(({ bien, cantidad, precio, importe }) =>
                  bien && cantidad && precio ? [{ bien, cantidad, precio, importe }] : [],
                ),
                deudas: deudasDe(recibidos),
              },
              fecha,
            )
          : undefined;
      return {
        total: aImporte(total),
        vuelto: aImporte(pago.vuelto),
        faltan: aImporte(pago.faltan),
        renglones: renglones.map((renglon) => ({
          tipo: renglon.tipo,
          ...(renglon.clase && { clase: renglon.clase, fecha_origen: renglon.fecha_origen ?? null }),
          concepto: renglon.concepto,
          importe: aImporte(renglon.importe),
          ...(renglon.rebaja && {
            rebaja: {
              importe: aImporte(renglon.rebaja.importe),
              motivo: renglon.rebaja.motivo,
              por_autorizar: renglon.rebaja.sobreElLimite,
            },
          }),
          ...(renglon.debe !== undefined && { debe: aImporte(renglon.debe) }),
        })),
        por_autorizar: aImporte(porAutorizar),
        ...(asiento && { asiento: asiento.map(({ cuenta, debe, haber }) => ({ cuenta, debe, haber })) }),
      };
    });
  }

  registrar(sesion: SesionCobros, cuerpo: CobroCajaDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    exigirPoderCargar(sesion, cuerpo.renglones);
    const { idPersona } = sesion;
    const hecho = this.idempotencia.ejecutar(REGISTRAR, solicitud, cuerpo, async (manager) => {
      const alumno = cuerpo.id_estudiante ?? null;
      await this.tomarTurno(manager, cuerpo);
      const fecha = await this.fecha(manager, sesion, cuerpo);
      if (alumno) {
        await this.exigirAlumno(manager, sesion, alumno, cuerpo);
        await bloquearAlumnos(manager, [alumno]);
      }
      const { renglones, pago, total } = await this.resolver(manager, cuerpo, { alumno, fecha });
      // Mejor enterarse al cobrar que cuando contabilidad quiera dar el check.
      await manager.query(`SELECT contabilidad.fn_exigir_periodo_abierto($1::date)`, [fecha]);
      if (alumno) {
        await exigirSinRepetir(manager, 'COBRO', cuerpo.es_otra, [
          ...[alumno, fecha, aImporte(total), aImporte(pago.efectivo), aImporte(pago.qr), aImporte(pago.aFavor)],
          pago.referencia,
        ]);
      }
      const idTienda = await tiendaDeQuienVende(manager, sesion, cuerpo.id_tienda);
      const numero = await siguienteNumero(manager, 'CB', fecha);
      const id = await this.escritura.insertar(manager, {
        ...{ numero, alumno, idTienda, fecha, total, pago, idPersona },
        observacion: cuerpo.observacion?.trim() || null,
      });
      await this.escritura.renglones(manager, { id, version: 1, alumno, fecha, idPersona }, renglones);
      await this.escritura.rebajas(manager, { id, alumno, fecha, idPersona }, renglones);
      await asignarQr(manager, numero, idPersona, [
        { referencia: pago.referencia ?? '', importe: pago.qr, total: cuerpo.qr_total },
      ]);
      await cobrarCobroEnCaja(manager, id, fecha, idPersona);
      return this.lectura.recibo(manager, sesion, id);
    });
    return hecho.catch(async (error: unknown) => {
      throw await conCobroDeEsaClave(this.dataSource, error, solicitud);
    });
  }

  /** Otra versión del mismo cobro. El alumno, la tienda y la fecha no cambian: eso es otro cobro. */
  corregir(sesion: SesionCobros, id: string, cuerpo: CorregirCobroDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    exigirPoderCargar(sesion, cuerpo.renglones);
    const { idPersona } = sesion;
    return this.idempotencia.ejecutar('cobro.corregir', solicitud, { id, ...cuerpo }, async (manager) => {
      const previa = await this.lectura.fila(manager, id);
      const suyo = previa.cobrado_por.id === idPersona;
      if (!suyo && !(sesion.revisa && previa.cobrador_de_baja)) throw noEncontrado('No se encontró el cobro.');
      if (!suyo && !cuerpo.motivo?.trim())
        throw falta('motivo', 'Escribe qué se corrigió en el cobro de otra persona.');
      await this.tomarTurno(manager, cuerpo);
      const antes = await this.escritura.bloquear(manager, id);
      if (antes.version_fila !== cuerpo.version_fila) {
        throw versionDeFila(await this.lectura.recibo(manager, sesion, id));
      }
      if (antes.estado !== 'OBSERVADO' && !(suyo && antes.estado === 'POR_REVISAR')) {
        throw conflicto('TRANSICION_NO_PERMITIDA', `El cobro ${antes.numero} ya no se puede corregir.`);
      }
      this.exigirLoMismo(antes, cuerpo);
      if (antes.viene_de && aCentavos(cuerpo.efectivo)) {
        throw regla(
          'SOLO_QR',
          'efectivo',
          `Ese cobro es lo que se pagó por QR en ${antes.viene_de}, y no entra a ninguna caja. Si falta algo, cóbralo aparte o anúlalo y cobra de nuevo.`,
        );
      }
      const alumno = antes.alumno?.id ?? null;
      if (alumno) exigirNoSerAlumno(idPersona, [alumno]);
      await conRespaldo(manager, alumno, sesion.revisa, () => this.otraVersion(manager, cuerpo, antes, idPersona));
      return this.lectura.recibo(manager, sesion, id);
    });
  }

  private async otraVersion(manager: EntityManager, cuerpo: CorregirCobroDto, antes: CobroFila, idPersona: string) {
    const [{ id, fecha }, alumno, hoy] = [antes, antes.alumno?.id ?? null, await hoyDe(manager)];
    const vendidos = await this.escritura.paquetes(manager, id);
    const { renglones, pago, total } = await conDocumento(manager, antes.numero, async () => {
      const nuevo = await this.resolver(manager, cuerpo, { alumno, fecha, idCobro: id, vendidos });
      await this.escritura.corregirPaquetes(manager, vendidos, nuevo.renglones, { hoy, idPersona });
      await this.escritura.soltarRebajas(manager, antes.rebajas, nuevo.renglones, idPersona);
      return nuevo;
    });
    const version = antes.version + 1;
    await this.escritura.actualizar(manager, id, {
      ...{ version, total, pago, idPersona, motivo: cuerpo.motivo?.trim() || null },
      observacion: cuerpo.observacion?.trim() || null,
    });
    await this.escritura.renglones(manager, { id, version, alumno, fecha, idPersona }, renglones);
    await this.escritura.rebajas(manager, { id, alumno, fecha, idPersona }, renglones);
    await asignarQr(manager, antes.numero, idPersona, [
      { referencia: pago.referencia ?? '', importe: pago.qr, total: cuerpo.qr_total },
    ]);
    // La caja del día en que se cobró puede estar cerrada: el cambio entra hoy.
    if (pago.efectivo !== aCentavos(antes.efectivo) || pago.qr !== aCentavos(antes.qr)) {
      await corregirEnCaja(manager, id, { fecha: hoy, idPersona }, 'id_cobro');
    }
  }

  private async resolver(
    manager: EntityManager,
    cuerpo: CobroCajaDto,
    contexto: {
      alumno: string | null;
      fecha: string;
      idCobro?: string;
      vendidos?: PaqueteDelCobro[];
      soloLeer?: boolean;
    },
  ): Promise<Resuelto> {
    const { alumno, fecha, soloLeer = false } = contexto;
    const renglones = await this.renglones.resolver(manager, cuerpo.renglones, contexto);
    const suma = (...tipos: string[]) =>
      renglones.filter(({ tipo }) => tipos.includes(tipo)).reduce((total, { importe }) => total + importe, 0);
    const total = renglones.reduce((acumulado, { importe }) => acumulado + importe, 0);
    // Antes que el pago: si cambió el precio, decir que faltan billetes no explica nada.
    if (!soloLeer && cuerpo.total_visto && aCentavos(cuerpo.total_visto) !== total) {
      const mensaje = `El total cambió: ahora son Bs ${aImporte(total)}. Revísalo con el alumno antes de cobrar.`;
      throw conflicto('TOTAL_CAMBIO', mensaje, { total: aImporte(total) });
    }
    const fiable = suma('PAQUETE', 'PRODUCTO', 'CARGO');
    const porPagar = { total, fiable, anticipos: suma('ANTICIPO'), tieneAlumno: alumno !== null };
    const pago = cuadrarPago(cuerpo, porPagar, soloLeer);
    if (alumno) await exigirSaldoAFavor(manager, { idEstudiante: alumno, fecha }, pago.aFavor);
    const partes = repartirDebe(renglones, pago.debe);
    renglones.forEach((renglon, i) => (renglon.debe = partes[i]));
    return { renglones, pago, total };
  }

  /** El efectivo entra a la caja del día en que se recibe: anotarlo en otro día le toca a contabilidad. */
  private async fecha(manager: EntityManager, { revisa }: SesionCobros, cuerpo: CobroCajaDto): Promise<string> {
    const fecha = await fechaDeDocumento(manager, cuerpo.fecha);
    if (revisa || fecha === (await hoyDe(manager))) return fecha;
    throw regla('FECHA_INVALIDA', 'fecha', 'En caja se cobra con la fecha de hoy. Con otra, lo registra contabilidad.');
  }

  /** Lo que pasa del límite no baja la deuda todavía. */
  private repartir(renglones: Renglon[]) {
    const recibidos = renglones.map(({ id_partida, importe, rebaja }) => ({
      ...{ id_partida, importe, rebajado: rebaja && !rebaja.sobreElLimite ? rebaja.importe : 0 },
    }));
    const porAutorizar = renglones.reduce((suma, { rebaja }) => suma + (rebaja?.sobreElLimite ? rebaja.importe : 0), 0);
    return { recibidos, porAutorizar };
  }

  private exigirLoMismo(antes: CobroFila, cuerpo: CorregirCobroDto): void {
    const cambios: Array<[string, string | null | undefined, string | null]> = [
      ['id_estudiante', cuerpo.id_estudiante, antes.alumno?.id ?? null],
      ['fecha', cuerpo.fecha, antes.fecha],
      ['id_tienda', cuerpo.id_tienda, antes.tienda?.id ?? null],
    ];
    const cambio = cambios.find(([, pedido, actual]) => pedido && pedido !== actual);
    if (!cambio) return;
    throw regla(
      'REGLA_NO_CUMPLIDA',
      cambio[0],
      'El alumno, la fecha y la tienda de un cobro no cambian. Anúlalo y regístralo otra vez.',
    );
  }

  /** Una clase puede reprogramarse, cancelarse o confirmarse mientras se cobra. */
  private async tomarTurno(manager: EntityManager, { renglones }: CobroCajaDto): Promise<void> {
    if (renglones.some(({ tipo }) => tipo === 'CLASE' || tipo === 'POR_CONFIRMAR')) {
      await manager.query(`SELECT servicios_educativos.fn_agenda_turno()`);
    }
  }

  /** A quien se dio de baja se le cobra lo que debe; no se le vende ni se le recibe nada más. */
  private async exigirAlumno(manager: EntityManager, { idPersona }: SesionCobros, id: string, cuerpo: CobroCajaDto) {
    exigirNoSerAlumno(idPersona, [id]);
    const [alumno] = (await manager.query(
      `SELECT e.estado_registro IS NOT FALSE AS activo FROM persona.persona_estudiante e WHERE e.id_persona = $1 AND ${EN_CAJA('e')}`,
      [id],
    )) as Array<{ activo: boolean }>;
    if (!alumno) throw noEncontrado('No se encontró al alumno.');
    if (alumno.activo) return;
    const mensaje = 'Este alumno está dado de baja: solo se le cobra lo que debe. Para venderle algo más, reactívalo.';
    const nuevo = cuerpo.renglones.findIndex(
      ({ tipo, clase }) => tipo === 'ANTICIPO' || tipo === 'PAQUETE' || clase === 'OTRO',
    );
    if (nuevo >= 0) throw regla('ALUMNO_DE_BAJA', 'tipo', mensaje, nuevo);
    const fia = cuerpo.renglones.some(({ tipo }) => tipo === 'PRODUCTO') && aCentavos(cuerpo.debe) > 0;
    if (fia) throw regla('ALUMNO_DE_BAJA', 'debe', mensaje);
    if (aCentavos(cuerpo.queda_a_favor)) throw regla('ALUMNO_DE_BAJA', 'queda_a_favor', mensaje);
  }
}
