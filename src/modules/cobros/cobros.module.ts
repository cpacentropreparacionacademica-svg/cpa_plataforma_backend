import { Module } from '@nestjs/common';
import { CommonModule } from '../../common/common.module';
import { EstadoCitaService } from '../agenda/servicios/estado-cita.service';
import { ReglasService } from '../agenda/servicios/reglas.service';
import { ContabilidadModule } from '../contabilidad/contabilidad.module';
import { CuentasCobrosService } from './cuentas-cobros.service';
import { BandejaService } from './declaraciones/bandeja.service';
import { ConfirmacionService } from './declaraciones/confirmacion.service';
import { DeclaracionesController } from './declaraciones/declaraciones.controller';
import { DeclaracionesLectura } from './declaraciones/declaraciones.lectura';
import { DeclaracionesService } from './declaraciones/declaraciones.service';
import { SaldoDeclaradoService } from './declaraciones/saldo-declarado.service';
import { CobrosService } from './deudas/cobros.service';
import { DeudasController } from './deudas/deudas.controller';
import { DeudasLectura } from './deudas/deudas.lectura';
import { DevolucionesService } from './deudas/devoluciones.service';
import { CobroMatriculaService } from './matriculas/cobro-matricula.service';
import { CursosEnLiquidacion } from './liquidaciones/cursos-en-liquidacion';
import { LiquidacionesController } from './liquidaciones/liquidaciones.controller';
import { LiquidacionesLectura } from './liquidaciones/liquidaciones.lectura';
import { LiquidacionesService } from './liquidaciones/liquidaciones.service';
import { PagosQrController } from './pagos-qr/pagos-qr.controller';
import { PagosQrService } from './pagos-qr/pagos-qr.service';
import { AsientoPaqueteService } from './paquetes/asiento-paquete.service';
import { PaquetesController } from './paquetes/paquetes.controller';
import { PaquetesLectura } from './paquetes/paquetes.lectura';
import { PaquetesService } from './paquetes/paquetes.service';
import { ReservasService } from './paquetes/reservas.service';
import { RevisionPaquetesService } from './paquetes/revision-paquetes.service';
import { VentaPaquetesService } from './paquetes/venta-paquetes.service';
import { RebajasLectura } from './reportes/rebajas.lectura';
import { ReportesCobrosService } from './reportes/reportes.service';
import { ReversionService } from './reversion.service';

/**
 * Cobros de clases: lo que declara el tutor, lo que confirma el contador, paquetes por horas,
 * deudas y pago a tutores. Se registra antes que Contabilidad, cuyas rutas comodín
 * (`contabilidad/:recurso/:id`) capturarían las de aquí.
 */
@Module({
  imports: [CommonModule, ContabilidadModule],
  controllers: [
    DeclaracionesController,
    PaquetesController,
    PagosQrController,
    DeudasController,
    LiquidacionesController,
  ],
  providers: [
    AsientoPaqueteService,
    PagosQrService,
    RevisionPaquetesService,
    SaldoDeclaradoService,
    VentaPaquetesService,
    BandejaService,
    CobroMatriculaService,
    CobrosService,
    ConfirmacionService,
    CuentasCobrosService,
    CursosEnLiquidacion,
    DeclaracionesLectura,
    DeclaracionesService,
    DeudasLectura,
    DevolucionesService,
    EstadoCitaService,
    LiquidacionesLectura,
    LiquidacionesService,
    PaquetesLectura,
    PaquetesService,
    RebajasLectura,
    ReglasService,
    ReportesCobrosService,
    ReservasService,
    ReversionService,
  ],
  exports: [
    CobroMatriculaService,
    DeclaracionesService,
    LiquidacionesLectura,
    ReglasService,
    ReportesCobrosService,
    ReversionService,
  ],
})
export class CobrosModule {}
