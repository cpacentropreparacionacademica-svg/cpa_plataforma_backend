import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { DataSource } from 'typeorm';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { cuerpo } from '../../agenda/dto/cuerpo.pipe';
import { ReversionService } from '../reversion.service';
import { ConfirmarDto, ConfirmarVariasDto, ContarDto, MotivoDto, ObservarDto, SaldoAFavorDto } from './bandeja.dto';
import { BandejaService, sesionContable } from './bandeja.service';
import { ConfirmacionService } from './confirmacion.service';
import { SaldoDeclaradoService } from './saldo-declarado.service';

/** Bandeja «Por confirmar» del contador. */
@ApiTags('cobros')
@ApiCookieAuth()
@Controller('contabilidad/declaraciones')
export class DeclaracionesController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly bandeja: BandejaService,
    private readonly confirmacion: ConfirmacionService,
    private readonly reversion: ReversionService,
    private readonly saldo: SaldoDeclaradoService,
  ) {}

  @Get()
  @RequirePermission('CONTABILIDAD.DECLARACION.READ')
  listar(@Req() { user }: Request, @Query() query: Record<string, unknown>) {
    return this.bandeja.listar(user, query);
  }

  @Post('confirmar')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.DECLARACION.CONFIRMAR')
  async confirmarVarias(
    @Req() { user }: Request,
    @Body(cuerpo(ConfirmarVariasDto)) datos: Readonly<ConfirmarVariasDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.confirmacion.confirmarVarias(await sesionContable(this.dataSource, user), datos, solicitud);
  }

  @Get(':id')
  @RequirePermission('CONTABILIDAD.DECLARACION.READ')
  una(@Req() { user }: Request, @Param('id') id: string) {
    return this.bandeja.una(user, id);
  }

  @Get(':id/historial')
  @RequirePermission('CONTABILIDAD.DECLARACION.READ')
  historial(@Param('id') id: string) {
    return this.bandeja.historial(id);
  }

  @Put(':id/recibido')
  @RequirePermission('CONTABILIDAD.DECLARACION.CONFIRMAR')
  async contar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(ContarDto)) datos: Readonly<ContarDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.confirmacion.contar(await sesionContable(this.dataSource, user), id, datos, solicitud);
  }

  @Post(':id/confirmar')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.DECLARACION.CONFIRMAR')
  async confirmar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(ConfirmarDto)) datos: Readonly<ConfirmarDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.confirmacion.confirmar(await sesionContable(this.dataSource, user), id, datos, solicitud);
  }

  @Post(':id/observar')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.DECLARACION.CONFIRMAR')
  async observar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(ObservarDto)) datos: Readonly<ObservarDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.confirmacion.observar(await sesionContable(this.dataSource, user), id, datos, solicitud);
  }

  /** Paga con el saldo a favor lo que el alumno quedó debiendo de esta clase. Cero lo quita. */
  @Post(':id/saldo-a-favor')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.DECLARACION.CONFIRMAR')
  async aplicarSaldo(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(SaldoAFavorDto)) datos: Readonly<SaldoAFavorDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.saldo.aplicar(await sesionContable(this.dataSource, user), id, datos, solicitud);
  }

  /** Anula la confirmación: su asiento inverso y todo lo que movió. */
  @Post(':id/devolver')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.TRANSACCION.REVERT')
  devolver(
    @Param('id') id: string,
    @Body(cuerpo(MotivoDto)) datos: Readonly<MotivoDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.reversion.devolverDeclaracion(String(solicitud.idUsuario), id, datos, solicitud);
  }
}
