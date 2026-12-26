import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { Idempotente, SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { DineroService } from './dinero.service';
import { DocumentosService } from './documentos.service';
import { InventarioYMayorService } from './inventario-y-mayor.service';
import { ProveedoresService } from './proveedores.service';
import { SinAsientoService } from './sin-asiento.service';

type Datos = Record<string, unknown>;

/** Lo que el centro debe y paga, visto desde contabilidad. */
@ApiTags('registros')
@ApiCookieAuth()
@Controller('registros')
export class CuentasDelCentroController {
  constructor(
    private readonly dinero: DineroService,
    private readonly proveedores: ProveedoresService,
    private readonly documentos: DocumentosService,
    private readonly sinAsiento: SinAsientoService,
    private readonly inventario: InventarioYMayorService,
  ) {}

  @Get('compra/opciones')
  @RequirePermission('INVENTARIO.BIEN_LOTE.CREATE')
  opcionesDeCompra(@Query('fecha') fecha: unknown) {
    return this.dinero.opciones(fecha);
  }

  /** Las mismas opciones, para quien paga proveedores y cuotas sin registrar compras. */
  @Get('deuda/opciones')
  @RequirePermission('DEUDA.DEUDA.READ')
  opcionesDeDeuda(@Query('fecha') fecha: unknown) {
    return this.dinero.opciones(fecha);
  }

  @Get('por-pagar')
  @RequirePermission('DEUDA.DEUDA.READ')
  porPagar() {
    return this.proveedores.porPagar();
  }

  @Post('proveedor/:id/pago')
  @RequirePermission('DEUDA.PAGO.CREATE')
  pagarProveedor(@Param('id') id: string, @Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.proveedores.pagar(id, datos, solicitud);
  }

  @Get('documentos')
  @RequirePermission('CONTABILIDAD.LIBRO_MAYOR.READ')
  listarDocumentos(@Query() query: Datos) {
    return this.documentos.listar(query);
  }

  @Post('documentos/:tipo/:id/anular')
  @RequirePermission('CONTABILIDAD.TRANSACCION.REVERT')
  anular(
    @Param('tipo') tipo: string,
    @Param('id') id: string,
    @Body() datos: Datos,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.documentos.anular(tipo, id, datos, solicitud);
  }

  @Get('sin-asiento')
  @RequirePermission('CONTABILIDAD.LIBRO_MAYOR.READ')
  listarSinAsiento(@Query() query: Datos) {
    return this.sinAsiento.listar(query);
  }

  @Post('sin-asiento')
  @RequirePermission('CONTABILIDAD.TRANSACCION.CON_MOVIMIENTOS')
  decidir(@Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.sinAsiento.decidir(datos, solicitud);
  }

  @Get('inventario-y-mayor')
  @RequirePermission('CONTABILIDAD.LIBRO_MAYOR.READ')
  compararInventario() {
    return this.inventario.comparar();
  }
}
