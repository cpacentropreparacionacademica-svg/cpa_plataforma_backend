import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { IdempotenciaService } from '../../../common/idempotencia/idempotencia.service';
import { exigirFechaContable } from '../../../common/utils/fecha-negocio.util';
import { aCentavos } from '../../agenda/dominio/dinero';
import { bloquearAlumnos, conflicto, exigirClave, hoyDe, numerarAsientos, regla, versionDeFila } from '../cobros.comun';
import { CuentasCobrosService } from '../cuentas-cobros.service';
import type { MotivoDto } from '../declaraciones/bandeja.dto';
import { soltarQrAnulado } from '../pagos-qr/qr-a-favor';
import { comprobantes, exigirEnBanco } from '../por-revisar/en-banco';
import { AsientoPaqueteService } from './asiento-paquete.service';
import { deshacerEnCaja } from './caja-paquetes';
import type { AnularDto } from './salida-de-caja';
import type { ConfirmarPaqueteDto, ObservarPaqueteDto } from './paquetes.dto';
import { PaqueteFila, PaquetesLectura } from './paquetes.lectura';
import { exigirOtroQueVendio, exigirSinCobro, exigirSinConfirmar, exigirSuyo, SesionPaquetes } from './sesion-paquetes';

/**
 * El dinero de un paquete lo revisa otra persona, como el de una clase. Hasta que confirma no hay
 * asiento: ni lo cobrado, ni la deuda, ni las horas que el centro debe.
 */
@Injectable()
export class RevisionPaquetesService {
  constructor(
    private readonly idempotencia: IdempotenciaService,
    private readonly asiento: AsientoPaqueteService,
    private readonly cuentas: CuentasCobrosService,
    private readonly lectura: PaquetesLectura,
  ) {}

  confirmar(sesion: SesionPaquetes, id: string, cuerpo: ConfirmarPaqueteDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    return this.idempotencia.ejecutar('paquete.confirmar', solicitud, { id, ...cuerpo }, async (manager) => {
      const fila = await this.tomar(manager, sesion, id, cuerpo.version_fila);
      for (const [campo, dicho, que] of [
        ['efectivo_recibido', fila.efectivo, 'en efectivo'],
        ['qr_recibido', fila.qr, 'por QR'],
      ] as const) {
        if (aCentavos(cuerpo[campo]) === aCentavos(dicho)) continue;
        throw regla(
          'IMPORTE_NO_COINCIDE',
          campo,
          `Se vendió con Bs ${dicho} ${que} y llegó Bs ${cuerpo[campo]}. Obsérvalo para que se corrija la venta.`,
        );
      }
      await exigirEnBanco(manager, fila.numero, { fecha: fila.fecha_venta, referencias: comprobantes([fila]) });
      const fecha = await this.fechaContable(manager, fila, cuerpo.fecha_contable);
      const [efectivo, qr, debe, precio, queda] = [
        ...[fila.efectivo, fila.qr, fila.debe, fila.precio, fila.queda_a_favor],
      ].map(aCentavos);
      const { id: alumno } = fila.alumno;
      const idTransaccion = await this.asiento.crear(manager, sesion.idPersona, {
        fecha,
        tipo: 'VENTA_PAQUETE',
        glosa: `${fila.numero} · ${fila.nombre}`,
        alumno,
        movimientos: [
          { id_cuenta: efectivo && (await this.cuentas.operativa(manager, 'CAJA')), debe: efectivo, haber: 0 },
          { id_cuenta: qr && (await this.cuentas.operativa(manager, 'BANCO_QR')), debe: qr, haber: 0 },
          { id_cuenta: debe && (await this.cuentas.de(manager, 'CXC_ALUMNO', alumno)), debe, haber: 0 },
          { id_cuenta: await this.cuentas.de(manager, 'PAQUETE', alumno), debe: 0, haber: precio },
          { id_cuenta: queda && (await this.cuentas.de(manager, 'SALDO_A_FAVOR', alumno)), debe: 0, haber: queda },
        ],
      });
      await this.anotar(manager, id, 'CONFIRMACION', fecha, sesion.idPersona, null, idTransaccion);
      await numerarAsientos(manager);
      return this.lectura.conKardex(manager, sesion, id);
    });
  }

  /** Vuelve a quien vendió. Mientras tanto no se reservan más horas; las ya reservadas siguen ahí. */
  observar(sesion: SesionPaquetes, id: string, cuerpo: ObservarPaqueteDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    return this.idempotencia.ejecutar('paquete.observar', solicitud, { id, ...cuerpo }, async (manager) => {
      await this.tomar(manager, sesion, id, cuerpo.version_fila);
      await this.anotar(manager, id, 'OBSERVACION', await hoyDe(manager), sesion.idPersona, cuerpo.motivo);
      return this.lectura.conKardex(manager, sesion, id);
    });
  }

  /** Quien vendió se equivocó: deshace la venta antes de que se confirme. */
  retirar(sesion: SesionPaquetes, id: string, cuerpo: MotivoDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    return this.idempotencia.ejecutar('paquete.retirar', solicitud, { id, ...cuerpo }, async (manager) => {
      exigirSuyo(sesion, await this.lectura.uno(manager, id));
      await this.anularSinConfirmar(manager, sesion.idPersona, id, cuerpo);
      return this.lectura.conKardex(manager, sesion, id);
    });
  }

  async anularSinConfirmar(
    manager: EntityManager,
    idPersona: string,
    id: string,
    { motivo, ...salida }: AnularDto,
  ): Promise<void> {
    await bloquearAlumnos(manager, [(await this.lectura.uno(manager, id)).alumno.id]);
    const fila = await this.lectura.uno(manager, id);
    exigirSinCobro(fila);
    exigirSinConfirmar(fila);
    if (fila.reservados > 0) {
      throw conflicto(
        'PAQUETE_USADO',
        `El paquete ${fila.numero} tiene horas reservadas por una clase. Deshaz o corrige primero esa clase.`,
      );
    }
    const hoy = await hoyDe(manager);
    await deshacerEnCaja(manager, id, { fecha: hoy, idPersona, salida });
    await this.anotar(manager, id, 'ANULACION', hoy, idPersona, motivo);
    await soltarQrAnulado(manager, fila.numero, idPersona, salida);
  }

  private async tomar(manager: EntityManager, sesion: SesionPaquetes, id: string, version: number) {
    await bloquearAlumnos(manager, [(await this.lectura.uno(manager, id)).alumno.id]);
    const fila = await this.lectura.uno(manager, id);
    if (fila.version_fila !== version) throw versionDeFila(await this.lectura.conKardex(manager, sesion, id));
    exigirSinCobro(fila);
    exigirSinConfirmar(fila);
    exigirOtroQueVendio(sesion, fila);
    return fila;
  }

  private async fechaContable(manager: EntityManager, fila: PaqueteFila, pedida?: string | null): Promise<string> {
    if (!pedida) return fila.fecha_venta;
    const fecha = exigirFechaContable(pedida, 'fecha_contable');
    if (fecha >= fila.fecha_venta && fecha <= (await hoyDe(manager))) return fecha;
    throw regla(
      'FECHA_INVALIDA',
      'fecha_contable',
      `La fecha contable va del día de la venta (${fila.fecha_venta}) a hoy.`,
    );
  }

  /** El kardex cambia el estado del paquete. Al anular salen todos sus minutos. */
  private async anotar(
    manager: EntityManager,
    id: string,
    tipo: 'CONFIRMACION' | 'OBSERVACION' | 'ANULACION',
    fecha: string,
    idPersona: string,
    motivo: string | null,
    idTransaccion: string | null = null,
  ): Promise<void> {
    await manager.query(
      `INSERT INTO contabilidad.paquete_movimiento (id_paquete_alumno, tipo, minutos, valor, fecha, motivo, id_transaccion, id_usuario)
       SELECT id_paquete_alumno, $2::text, CASE $2::text WHEN 'ANULACION' THEN minutos ELSE 0 END, CASE $2::text WHEN 'ANULACION' THEN precio ELSE 0 END,
              $3, $4, $5, $6 FROM contabilidad.paquete_alumno WHERE id_paquete_alumno = $1`,
      [id, tipo, fecha, motivo, idTransaccion, idPersona],
    );
  }
}
