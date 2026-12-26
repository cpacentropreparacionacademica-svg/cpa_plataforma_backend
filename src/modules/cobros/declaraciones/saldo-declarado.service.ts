import { Injectable } from '@nestjs/common';
import { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { aCentavos, aImporte } from '../../agenda/dominio/dinero';
import { bloquearAlumnos, exigirClave, regla } from '../cobros.comun';
import { exigirSaldoAFavor } from '../deudas/saldo-a-favor';
import type { SaldoAFavorDto } from './bandeja.dto';
import { ConfirmacionService } from './confirmacion.service';
import { DeclaracionesLectura, SesionContable } from './declaraciones.lectura';
import { otraVersion } from './otra-version';

/**
 * Pagar con el saldo a favor lo que una clase dejó debiendo, antes de confirmarla. Mueve dinero
 * entre «debe» y «saldo a favor»: lo cobrado no cambia y todavía no hay asiento.
 */
@Injectable()
export class SaldoDeclaradoService {
  constructor(
    private readonly confirmacion: ConfirmacionService,
    private readonly lectura: DeclaracionesLectura,
  ) {}

  aplicar(sesion: SesionContable, id: string, cuerpo: SaldoAFavorDto, solicitud: SolicitudIdempotente) {
    exigirClave(solicitud);
    return this.confirmacion.ejecutar('saldo-a-favor', solicitud, { id, ...cuerpo }, async (manager) => {
      const fila = await this.confirmacion.tomar(manager, sesion, id, cuerpo.version_fila);
      const { id_estudiante: idEstudiante } = cuerpo;
      const alumno = fila.alumnos.find((uno) => uno.id === idEstudiante);
      if (!alumno) throw regla('REFERENCIA_INEXISTENTE', 'id_estudiante', 'Ese alumno no está en la clase.');
      const importe = aCentavos(cuerpo.importe);
      const cambio = importe - aCentavos(alumno.saldo_a_favor);
      if (cambio > aCentavos(alumno.debe)) {
        const hasta = aImporte(aCentavos(alumno.debe) + aCentavos(alumno.saldo_a_favor));
        throw regla(
          'PAGO_MAYOR_A_LA_DEUDA',
          'importe',
          `De esta clase se pueden pagar hasta Bs ${hasta} con su saldo.`,
        );
      }
      if (cambio !== 0) {
        await bloquearAlumnos(manager, [idEstudiante]);
        const { fecha, id_cita: idCita } = fila;
        await exigirSaldoAFavor(manager, { idEstudiante, fecha, idCita }, importe);
        const [de, a] = cambio > 0 ? (['debe', 'saldo_a_favor'] as const) : (['saldo_a_favor', 'debe'] as const);
        await otraVersion(
          manager,
          fila,
          { idEstudiante, de, a, importe: aImporte(Math.abs(cambio)) },
          {
            tipo: 'SALDO_A_FAVOR',
            motivo: `${alumno.nombre}: Bs ${aImporte(importe)} de su saldo a favor`,
            idPersona: sesion.idPersona,
          },
        );
      }
      return this.lectura.una(manager, sesion, id);
    });
  }
}
