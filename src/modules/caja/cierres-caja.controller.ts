import { Body, Controller, Get, Param, Post, Query, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { Idempotente, SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { ReabrirCierreDto, RevisarCierreDto } from './dto/cierre-caja.dto';
import { RevisionCierresService } from './revision-cierres.service';

/** Las cajas de todos. La propia se cierra en `/caja/cierres`. */
@ApiTags('caja')
@ApiCookieAuth()
@Controller('cierres-caja')
export class CierresCajaController {
  constructor(private readonly cierres: RevisionCierresService) {}

  @Get()
  @RequirePermission('CAJA.CIERRES.VER')
  listar(@Query() query: Record<string, unknown>) {
    return this.cierres.listar(query);
  }

  @Get(':id')
  @RequirePermission('CAJA.CIERRES.VER')
  obtener(@Param('id') id: string) {
    return this.cierres.obtener(id);
  }

  @Post(':id/revisar')
  @RequirePermission('CAJA.CIERRES.REVISAR')
  revisar(
    @Param('id') id: string,
    @Body() dto: RevisarCierreDto,
    @Req() request: Request,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cierres.revisar(id, dto, request.user!.idPersona, solicitud);
  }

  @Post(':id/reabrir')
  @RequirePermission('CAJA.CIERRES.REABRIR')
  reabrir(
    @Param('id') id: string,
    @Body() dto: ReabrirCierreDto,
    @Req() request: Request,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cierres.reabrir(id, dto.motivo, request.user!.idPersona, solicitud);
  }
}
