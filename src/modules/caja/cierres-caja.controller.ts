import { Body, Controller, Get, Param, Post, Query, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { Idempotente, SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { CajasSinCerrarService } from './cajas-sin-cerrar.service';
import { CierreCajaService } from './cierre-caja.service';
import { CerrarCajaAjenaDto, ReabrirCierreDto, RevisarCierreDto } from './dto/cierre-caja.dto';
import { RevisionCierresService } from './revision-cierres.service';

/** Las cajas de todos. La propia se cierra en `/caja/cierres`. */
@ApiTags('caja')
@ApiCookieAuth()
@Controller('cierres-caja')
export class CierresCajaController {
  constructor(
    private readonly cierres: RevisionCierresService,
    private readonly pendientes: CajasSinCerrarService,
    private readonly caja: CierreCajaService,
  ) {}

  @Get()
  @RequirePermission('CAJA.CIERRES.VER')
  listar(@Query() query: Record<string, unknown>, @Req() request: Request) {
    return this.cierres.listar(query, request.user!.idPersona);
  }

  /** Va antes de `:id`, que si no la tomaría por un número de cierre. */
  @Get('sin-cerrar')
  @RequirePermission('CAJA.CIERRES.VER')
  sinCerrar(@Query() query: Record<string, unknown>) {
    return this.pendientes.listar(query);
  }

  @Get(':id')
  @RequirePermission('CAJA.CIERRES.VER')
  obtener(@Param('id') id: string, @Req() request: Request) {
    return this.cierres.obtener(id, request.user!.idPersona);
  }

  /** Entra quien ve las cajas; cerrar una ajena es de contabilidad o dirección. */
  @Post('cerrar')
  @RequirePermission('CAJA.CIERRES.VER')
  async cerrar(
    @Body() dto: CerrarCajaAjenaDto,
    @Req() request: Request,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    const actor = request.user!.idPersona;
    const data = await this.cierres.obtener(await this.caja.cerrarAjena(actor, dto, solicitud), actor);
    return { success: true, message: `Caja cerrada: ${String(data.numero)}.`, data };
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
