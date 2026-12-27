import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { DataSource } from 'typeorm';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { cuerpo } from '../../agenda/dto/cuerpo.pipe';
import { MotivoDto } from '../declaraciones/bandeja.dto';
import { AnularDto } from './salida-de-caja';
import { ReversionService } from '../reversion.service';
import {
  ConfirmarPaqueteDto,
  CorregirPaqueteDto,
  ObservarPaqueteDto,
  ProrrogarPaqueteDto,
  VencerPaquetesDto,
  VenderPaqueteDto,
} from './paquetes.dto';
import { PaquetesLectura } from './paquetes.lectura';
import { PaquetesService } from './paquetes.service';
import { RevisionPaquetesService } from './revision-paquetes.service';
import { sesionDePaquetes } from './sesion-paquetes';
import { VentaPaquetesService } from './venta-paquetes.service';

/** Vende quien atiende; el dinero lo confirma contabilidad. Un cajero ve los suyos en `caja/paquetes`. */
@ApiTags('cobros')
@ApiCookieAuth()
@Controller('contabilidad/paquetes')
export class PaquetesController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly lectura: PaquetesLectura,
    private readonly venta: VentaPaquetesService,
    private readonly revision: RevisionPaquetesService,
    private readonly paquetes: PaquetesService,
    private readonly reversion: ReversionService,
  ) {}

  @Get()
  @RequirePermission('CONTABILIDAD.PAQUETE.READ')
  async listar(@Req() { user }: Request, @Query() query: Record<string, unknown>) {
    return this.lectura.listar(this.dataSource, await sesionDePaquetes(this.dataSource, user), query);
  }

  /** Lo que se puede vender. */
  @Get('catalogo')
  @RequirePermission('CONTABILIDAD.PAQUETE.VENDER')
  catalogo() {
    return this.lectura.catalogo(this.dataSource);
  }

  @Post()
  @RequirePermission('CONTABILIDAD.PAQUETE.VENDER')
  async vender(
    @Req() { user }: Request,
    @Body(cuerpo(VenderPaqueteDto)) datos: Readonly<VenderPaqueteDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.venta.vender(await sesionDePaquetes(this.dataSource, user), datos, solicitud);
  }

  @Post('vencer')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.DECLARACION.CONFIRMAR')
  async vencer(
    @Req() { user }: Request,
    @Body(cuerpo(VencerPaquetesDto)) datos: Readonly<VencerPaquetesDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.paquetes.vencer(await sesionDePaquetes(this.dataSource, user), datos, solicitud);
  }

  @Get(':id')
  @RequirePermission('CONTABILIDAD.PAQUETE.READ')
  async uno(@Req() { user }: Request, @Param('id') id: string) {
    return this.lectura.conKardex(this.dataSource, await sesionDePaquetes(this.dataSource, user), id);
  }

  @Post(':id/confirmar')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.DECLARACION.CONFIRMAR')
  async confirmar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(ConfirmarPaqueteDto)) datos: Readonly<ConfirmarPaqueteDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.revision.confirmar(await sesionDePaquetes(this.dataSource, user), id, datos, solicitud);
  }

  @Post(':id/observar')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.DECLARACION.CONFIRMAR')
  async observar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(ObservarPaqueteDto)) datos: Readonly<ObservarPaqueteDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.revision.observar(await sesionDePaquetes(this.dataSource, user), id, datos, solicitud);
  }

  @Post(':id/corregir')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.PAQUETE.VENDER')
  async corregir(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(CorregirPaqueteDto)) datos: Readonly<CorregirPaqueteDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.venta.corregir(await sesionDePaquetes(this.dataSource, user), id, datos, solicitud);
  }

  @Post(':id/retirar')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.PAQUETE.VENDER')
  async retirar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(MotivoDto)) datos: Readonly<MotivoDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.revision.retirar(await sesionDePaquetes(this.dataSource, user), id, datos, solicitud);
  }

  @Post(':id/prorrogar')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.DECLARACION.CONFIRMAR')
  async prorrogar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(ProrrogarPaqueteDto)) datos: Readonly<ProrrogarPaqueteDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.paquetes.prorrogar(await sesionDePaquetes(this.dataSource, user), id, datos, solicitud);
  }

  /** Confirmado, revierte su asiento; sin confirmar, lo retira. */
  @Post(':id/anular')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.TRANSACCION.REVERT')
  async anular(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(AnularDto)) datos: Readonly<AnularDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.reversion.anularPaquete(await sesionDePaquetes(this.dataSource, user), id, datos, solicitud);
  }
}
