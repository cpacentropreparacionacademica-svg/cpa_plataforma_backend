import { Module } from '@nestjs/common';
import { CommonModule } from '../../common/common.module';
import { SharedCrudModule } from '../shared-crud/shared-crud.module';
import { AdjuntosController } from './adjuntos.controller';
import { AdjuntosService } from './adjuntos.service';
import { ContabilidadController } from './contabilidad.controller';
import { AnulacionController } from './asiento/anulacion.controller';
import { AnulacionRepository } from './asiento/anulacion.repository';
import { AnulacionService } from './asiento/anulacion.service';
import { AsientoService } from './asiento/asiento.service';
import { ContabilidadArchivoService } from './contabilidad-archivo.service';
import { AperturaService } from './gestion/apertura.service';
import { BalancesService } from './gestion/balances.service';
import { CalculoCierreService } from './gestion/calculo-cierre.service';
import { CierreService } from './gestion/cierre.service';
import { ControlService } from './gestion/control.service';
import { GestionRepository } from './gestion/gestion.repository';
import { GestionesController } from './gestion/gestiones.controller';
import { GestionesService } from './gestion/gestiones.service';
import { ReaperturaService } from './gestion/reapertura.service';
import { AsientosDelBancoService } from './conciliacion/asientos-del-banco.service';
import { CierreBancarioService } from './conciliacion/cierre-bancario.service';
import { ConciliacionController } from './conciliacion/conciliacion.controller';
import { CuentasBancariasController } from './conciliacion/cuentas-bancarias.controller';
import { CuentasBancariasService } from './conciliacion/cuentas-bancarias.service';
import { EmparejamientosRepository } from './conciliacion/emparejamientos.repository';
import { EmparejamientosService } from './conciliacion/emparejamientos.service';
import { ExtractosRepository } from './conciliacion/extracto/extractos.repository';
import { ExtractosService } from './conciliacion/extracto/extractos.service';
import { PropuestasService } from './conciliacion/propuestas.service';
import { ReglasService } from './conciliacion/reglas.service';
import { CuentasEstudianteService } from './parte-clases/cuentas-estudiante.service';
import { VentaClaseNormalizer } from './parte-clases/venta-clase.normalizer';
import { VentaClaseRepository } from './parte-clases/venta-clase.repository';
import { VentaClaseService } from './parte-clases/venta-clase.service';
import { ContabilidadComprobacionService } from './reportes/contabilidad-comprobacion.service';
import { ContabilidadEstadosFinancierosService } from './reportes/contabilidad-estados-financieros.service';
import { ContabilidadLibrosService } from './reportes/contabilidad-libros.service';
import { ContabilidadPeriodosService } from './reportes/contabilidad-periodos.service';
import { ContabilidadReportesController } from './reportes/contabilidad-reportes.controller';
import { ContabilidadSelectoresService } from './reportes/contabilidad-selectores.service';
import { VentaProductoAsientoService } from './venta-producto/venta-producto-asiento.service';
import { VentaProductoController } from './venta-producto/venta-producto.controller';
import { VentaProductoNormalizer } from './venta-producto/venta-producto.normalizer';
import { VentaProductoRepository } from './venta-producto/venta-producto.repository';
import { VentaProductoService } from './venta-producto/venta-producto.service';
import { VentaProductoValuacionService } from './venta-producto/venta-producto-valuacion.service';

@Module({
  imports: [CommonModule, SharedCrudModule],
  /**
   * Los reportes, las gestiones y la conciliación van PRIMERO a propósito.
   * ContabilidadController declara rutas comodín `:resourcePath/:id`, que capturarían
   * `GET /api/contabilidad/reportes/libro-diario` y responderían «recurso no encontrado».
   * Nest resuelve las rutas en el orden en que se registran los controladores.
   */
  controllers: [
    ContabilidadReportesController,
    GestionesController,
    CuentasBancariasController,
    ConciliacionController,
    VentaProductoController,
    AnulacionController,
    AdjuntosController,
    ContabilidadController,
  ],
  providers: [
    AdjuntosService,
    AsientoService,
    AnulacionService,
    AnulacionRepository,
    GestionRepository,
    GestionesService,
    BalancesService,
    AperturaService,
    ControlService,
    CalculoCierreService,
    CierreService,
    ReaperturaService,
    CuentasBancariasService,
    ExtractosRepository,
    ExtractosService,
    PropuestasService,
    EmparejamientosRepository,
    EmparejamientosService,
    AsientosDelBancoService,
    ReglasService,
    CierreBancarioService,
    CuentasEstudianteService,
    VentaClaseNormalizer,
    VentaClaseRepository,
    VentaClaseService,
    ContabilidadArchivoService,
    ContabilidadComprobacionService,
    ContabilidadLibrosService,
    ContabilidadEstadosFinancierosService,
    ContabilidadPeriodosService,
    ContabilidadSelectoresService,
    VentaProductoNormalizer,
    VentaProductoRepository,
    VentaProductoValuacionService,
    VentaProductoAsientoService,
    VentaProductoService,
  ],
  exports: [
    AnulacionService,
    AsientoService,
    CuentasEstudianteService,
    VentaProductoAsientoService,
    VentaProductoRepository,
    VentaProductoValuacionService,
  ],
})
export class ContabilidadModule {}
