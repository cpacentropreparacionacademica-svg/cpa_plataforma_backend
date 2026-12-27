import { createHash } from 'node:crypto';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { detalleDeError } from '../../../common/errors/error-negocio';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { AuthUser } from '../../../common/types/auth-user.type';
import { RevisionCierresService } from '../../caja/revision-cierres.service';
import { RevisionCobrosService } from '../caja/revision-cobros.service';
import type { SesionCobros } from '../caja/sesion-cobros';
import { CastigosService } from '../castigos/castigos.service';
import { conflicto, exigirClave, regla, separacion } from '../cobros.comun';
import { ConfirmacionService } from '../declaraciones/confirmacion.service';
import { DeclaracionesLectura } from '../declaraciones/declaraciones.lectura';
import { PaquetesLectura } from '../paquetes/paquetes.lectura';
import { RevisionPaquetesService } from '../paquetes/revision-paquetes.service';
import { sesionDePaquetes } from '../paquetes/sesion-paquetes';
import { RebajaLectura } from '../rebajas/rebajas.lectura';
import { RebajasService } from '../rebajas/rebajas.service';
import { enBanco, qrSinBanco } from './en-banco';
import type { CheckDto, DocumentoPorRevisarDto, TipoPorRevisar } from './por-revisar.dto';

/** Un paquete va antes que la clase que usa sus horas, y un cobro antes que la clase que usa su anticipo. */
const TURNO: Record<TipoPorRevisar, number> = {
  COBRO: 1,
  PAQUETE: 2,
  REBAJA: 3,
  MATRICULA: 4,
  CLASE: 5,
  CASTIGO: 6,
  CIERRE_CAJA: 7,
};

/**
 * El check a varios de una vez. Cada documento va en su propia transacción y por su mismo servicio, con
 * todas sus reglas: uno que falla no arrastra a los demás. El efectivo se da por llegado como se declaró.
 */
@Injectable()
export class CheckService {
  private readonly logger = new Logger(CheckService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly cobros: RevisionCobrosService,
    private readonly declaraciones: ConfirmacionService,
    private readonly lecturaDeclaraciones: DeclaracionesLectura,
    private readonly paquetes: RevisionPaquetesService,
    private readonly lecturaPaquetes: PaquetesLectura,
    private readonly rebajas: RebajasService,
    private readonly lecturaRebajas: RebajaLectura,
    private readonly castigos: CastigosService,
    private readonly cierres: RevisionCierresService,
  ) {}

  async revisar(
    sesion: SesionCobros,
    usuario: AuthUser | undefined,
    { documentos }: CheckDto,
    solicitud: SolicitudIdempotente,
  ) {
    exigirClave(solicitud);
    const vistos = new Set<string>();
    documentos.forEach(({ tipo, id }, index) => {
      if (vistos.has(`${tipo}:${id}`)) throw regla('DUPLICADO', 'id', 'El mismo documento está dos veces.', index);
      vistos.add(`${tipo}:${id}`);
    });
    const hechos: Array<{ tipo: TipoPorRevisar; id: string }> = [];
    const fallidos: Array<{ tipo: TipoPorRevisar; id: string; code: string; message: string }> = [];
    for (const documento of [...documentos].sort((a, b) => TURNO[a.tipo] - TURNO[b.tipo])) {
      const { tipo, id } = documento;
      try {
        await this.uno(sesion, usuario, documento, this.solicitudDe(solicitud, documento));
        hechos.push({ tipo, id });
      } catch (error) {
        fallidos.push({ tipo, id, ...this.motivo(error) });
      }
    }
    return { hechos, fallidos };
  }

  private async uno(
    sesion: SesionCobros,
    usuario: AuthUser | undefined,
    { tipo, id, version_fila }: DocumentoPorRevisarDto,
    solicitud: SolicitudIdempotente,
  ): Promise<unknown> {
    const { idPersona } = sesion;
    if (tipo === 'CASTIGO') {
      this.exigir(sesion.apruebaCastigos, 'Un castigo lo aprueba dirección.');
      return this.castigos.aprobar(sesion, id, {}, solicitud, version_fila);
    }
    if (tipo === 'CIERRE_CAJA') {
      this.exigir(sesion.revisaCajas, 'No tienes permiso para revisar cierres de caja.');
      // La diferencia no cambia: un cierre no se edita.
      const { numero, diferencia } = await this.cierres.obtener(id);
      if (Number(diferencia)) {
        throw conflicto(
          'CIERRE_CON_DIFERENCIA',
          `El cierre ${String(numero)} no cuadra por Bs ${String(diferencia)}. Ábrelo y revísalo solo.`,
        );
      }
      return this.cierres.revisar(id, { posteriores: version_fila }, idPersona, solicitud);
    }
    if (tipo === 'REBAJA') {
      const { estado } = await this.lecturaRebajas.fila(this.dataSource, id);
      if (estado === 'POR_AUTORIZAR') {
        this.exigir(sesion.autorizaRebajas, 'Esa rebaja pasa del límite: la aprueba quien autoriza rebajas.');
        return this.rebajas.aprobar(sesion, id, { version_fila }, solicitud);
      }
    }
    this.exigir(sesion.revisa, 'No tienes permiso para revisar cobros.');
    if (tipo === 'REBAJA') return this.rebajas.revisar(sesion, id, { version_fila }, solicitud);
    if (tipo === 'COBRO') return this.cobros.revisar(sesion, id, { version_fila }, solicitud);
    if (tipo === 'PAQUETE') {
      const { efectivo, qr, estado, fecha_venta, referencia_qr, numero } = await this.lecturaPaquetes.uno(
        this.dataSource,
        id,
      );
      if (estado === 'POR_CONFIRMAR') await this.exigirEnBanco(numero, fecha_venta, Number(qr) ? [referencia_qr] : []);
      return this.paquetes.confirmar(
        await sesionDePaquetes(this.dataSource, usuario),
        id,
        { version_fila, efectivo_recibido: efectivo, qr_recibido: qr },
        solicitud,
      );
    }
    const fila = await this.lecturaDeclaraciones.fila(this.dataSource, id);
    if ((fila.origen === 'MATRICULA') !== (tipo === 'MATRICULA')) {
      throw regla('REFERENCIA_INEXISTENTE', 'tipo', 'Ese documento no es de ese tipo.');
    }
    if (fila.estado === 'POR_CONFIRMAR') {
      const conQr = fila.alumnos.filter(({ qr }) => Number(qr) > 0);
      await this.exigirEnBanco(
        fila.numero,
        fila.fecha,
        conQr.map(({ referencia_qr }) => referencia_qr),
      );
    }
    return this.declaraciones.confirmar({ idPersona, confirma: true }, id, { version_fila }, solicitud, true);
  }

  /** De a varios nadie mira el banco uno por uno: si el extracto dice que no llegó, no pasa. */
  private async exigirEnBanco(numero: string, fecha: string, vistas: Array<string | null>): Promise<void> {
    const referencias = vistas.filter((referencia): referencia is string => !!referencia);
    const [llego] = await enBanco(this.dataSource, [{ fecha, referencias }]);
    if (llego === false) throw qrSinBanco(numero, referencias);
  }

  private exigir(puede: boolean, mensaje: string): void {
    if (!puede) throw separacion(mensaje);
  }

  /** Cada documento con su propia clave: repetir el envío no vuelve a hacer lo ya hecho. */
  private solicitudDe({ clave, idUsuario }: SolicitudIdempotente, { tipo, id }: DocumentoPorRevisarDto) {
    return { idUsuario, clave: createHash('sha256').update(`${clave}:${tipo}:${id}`).digest('hex') };
  }

  private motivo(error: unknown): { code: string; message: string } {
    if (error instanceof HttpException) {
      return { code: detalleDeError(error, error.getStatus()).code, message: error.message };
    }
    this.logger.error('Un documento no se pudo revisar', error instanceof Error ? error.stack : String(error));
    return { code: 'ERROR_INTERNO', message: 'No se pudo revisar por un problema del sistema. Inténtalo otra vez.' };
  }
}
