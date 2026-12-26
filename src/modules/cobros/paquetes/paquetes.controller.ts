import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { DataSource } from 'typeorm';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { cuerpo } from '../../agenda/dto/cuerpo.pipe';
import { MotivoDto } from '../declaraciones/bandeja.dto';
import { ReversionService } from '../reversion.service';
import { ProrrogarPaqueteDto, VencerPaquetesDto, VenderPaqueteDto } from './paquetes.dto';
import { PaquetesLectura } from './paquetes.lectura';
import { PaquetesService } from './paquetes.service';

@ApiTags('cobros')
@ApiCookieAuth()
@Controller('contabilidad/paquetes')
export class PaquetesController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly lectura: PaquetesLectura,
    private readonly paquetes: PaquetesService,
    private readonly reversion: ReversionService,
  ) {}

  @Get()
  @RequirePermission('CONTABILIDAD.PAQUETE.READ')
  listar(@Query() query: Record<string, unknown>) {
    return this.lectura.listar(this.dataSource, query);
  }

  @Post()
  @RequirePermission('CONTABILIDAD.PAQUETE.VENDER')
  vender(
    @Body(cuerpo(VenderPaqueteDto)) datos: Readonly<VenderPaqueteDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.paquetes.vender(String(solicitud.idUsuario), datos, solicitud);
  }

  @Post('vencer')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.DECLARACION.CONFIRMAR')
  vencer(
    @Body(cuerpo(VencerPaquetesDto)) datos: Readonly<VencerPaquetesDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.paquetes.vencer(String(solicitud.idUsuario), datos, solicitud);
  }

  @Get(':id')
  @RequirePermission('CONTABILIDAD.PAQUETE.READ')
  uno(@Param('id') id: string) {
    return this.lectura.conKardex(this.dataSource, id);
  }

  @Post(':id/prorrogar')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.PAQUETE.VENDER')
  prorrogar(
    @Param('id') id: string,
    @Body(cuerpo(ProrrogarPaqueteDto)) datos: Readonly<ProrrogarPaqueteDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.paquetes.prorrogar(String(solicitud.idUsuario), id, datos, solicitud);
  }

  @Post(':id/anular')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.TRANSACCION.REVERT')
  anular(
    @Param('id') id: string,
    @Body(cuerpo(MotivoDto)) datos: Readonly<MotivoDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.reversion.anularPaquete(String(solicitud.idUsuario), id, datos, solicitud);
  }
}
