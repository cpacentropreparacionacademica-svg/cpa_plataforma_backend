import { Body, Controller, Param, Post } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente, SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { AnulacionService } from './anulacion.service';

@ApiTags('contabilidad')
@ApiCookieAuth()
@Controller('contabilidad/venta')
export class AnulacionController {
  constructor(private readonly anulacion: AnulacionService) {}

  /** `:id` es el `id_transaccion` de la venta, sea de tienda o de clase. */
  @Post(':id/anular')
  @RequirePermission('CONTABILIDAD.TRANSACCION.REVERT')
  anular(
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.anulacion.anularVenta(id, body, solicitud);
  }
}
