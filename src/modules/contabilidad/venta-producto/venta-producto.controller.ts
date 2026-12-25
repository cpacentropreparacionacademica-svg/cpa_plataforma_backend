import { Body, Controller, Post } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente, SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { VentaProductoService } from './venta-producto.service';
import { VentaProductoBody } from './venta-producto.types';

/**
 * Se registra antes que ContabilidadController, cuyas rutas comodín
 * `:resourcePath/:id` capturarían `contabilidad/venta-producto/registrar`.
 */
@ApiTags('contabilidad')
@ApiCookieAuth()
@Controller('contabilidad/venta-producto')
export class VentaProductoController {
  constructor(private readonly ventaProducto: VentaProductoService) {}

  @Post('registrar')
  @RequirePermission('CONTABILIDAD.VENTA_PRODUCTO.REGISTRAR')
  registrar(@Body() body: VentaProductoBody, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.ventaProducto.registrar(body, solicitud);
  }
}
