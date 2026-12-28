import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { DataSource } from 'typeorm';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { cuerpo } from '../../agenda/dto/cuerpo.pipe';
import { sesionDeCobros } from '../caja/sesion-cobros';
import { PedirHorasAFavorDto, ResolverHorasAFavorDto } from './horas-a-favor.dto';
import { HorasAFavorLectura } from './horas-a-favor.lectura';
import { HorasAFavorService } from './horas-a-favor.service';

const REVISAR = 'CONTABILIDAD.DECLARACION.CONFIRMAR';

/** Lo pide quien vende paquetes y lo revisa contabilidad, también desde la bandeja. */
@ApiTags('cobros')
@ApiCookieAuth()
@Controller('contabilidad/horas-a-favor')
export class HorasAFavorController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly lectura: HorasAFavorLectura,
    private readonly horas: HorasAFavorService,
  ) {}

  @Get(':id')
  @RequirePermission('CONTABILIDAD.PAQUETE.READ')
  async uno(@Req() { user }: Request, @Param('id') id: string) {
    return this.lectura.vista(this.dataSource, await sesionDeCobros(this.dataSource, user), id);
  }

  @Post()
  @RequirePermission('CONTABILIDAD.PAQUETE.VENDER')
  async pedir(
    @Req() { user }: Request,
    @Body(cuerpo(PedirHorasAFavorDto)) datos: Readonly<PedirHorasAFavorDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.horas.pedir(await sesionDeCobros(this.dataSource, user), datos, solicitud);
  }

  @Post(':id/aprobar')
  @HttpCode(200)
  @RequirePermission(REVISAR)
  async aprobar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(ResolverHorasAFavorDto)) datos: Readonly<ResolverHorasAFavorDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.horas.aprobar(await sesionDeCobros(this.dataSource, user), id, datos, solicitud);
  }

  @Post(':id/rechazar')
  @HttpCode(200)
  @RequirePermission(REVISAR)
  async rechazar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(ResolverHorasAFavorDto)) datos: Readonly<ResolverHorasAFavorDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.horas.rechazar(await sesionDeCobros(this.dataSource, user), id, datos, solicitud);
  }
}
