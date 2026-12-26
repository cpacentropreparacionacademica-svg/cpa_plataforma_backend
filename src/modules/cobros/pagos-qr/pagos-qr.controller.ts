import { Body, Controller, Get, Param, Put, Query } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { cuerpo } from '../../agenda/dto/cuerpo.pipe';
import { CorregirTotalQrDto } from './pagos-qr.dto';
import { PagosQrService } from './pagos-qr.service';

/** Un pago por QR con todas las clases, paquetes y recibos que lo usan. */
@ApiTags('cobros')
@ApiCookieAuth()
@Controller('contabilidad/pagos-qr')
export class PagosQrController {
  constructor(private readonly pagos: PagosQrService) {}

  @Get()
  @RequirePermission('CONTABILIDAD.DECLARACION.READ')
  listar(@Query() query: Record<string, unknown>) {
    return this.pagos.listar(query);
  }

  @Get(':referencia')
  @RequirePermission('CONTABILIDAD.DECLARACION.READ')
  uno(@Param('referencia') referencia: string) {
    return this.pagos.uno(referencia);
  }

  @Put(':referencia')
  @RequirePermission('CONTABILIDAD.DECLARACION.CONFIRMAR')
  corregir(
    @Param('referencia') referencia: string,
    @Body(cuerpo(CorregirTotalQrDto)) datos: Readonly<CorregirTotalQrDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.pagos.corregir(String(solicitud.idUsuario), referencia, datos, solicitud);
  }
}
