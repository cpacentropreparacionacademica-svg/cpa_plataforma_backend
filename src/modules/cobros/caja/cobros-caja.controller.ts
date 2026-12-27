import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { DataSource } from 'typeorm';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { AlcancePersona } from '../../../common/propiedad/alcance-tutor';
import { Alcance, SoloLoMio } from '../../../common/propiedad/solo-lo-mio.decorator';
import { cuerpo } from '../../agenda/dto/cuerpo.pipe';
import { RebajarDto } from '../rebajas/rebajas.dto';
import { RebajasService } from '../rebajas/rebajas.service';
import { AnularCobroPropioDto, CobroCajaDto, CorregirCobroDto } from './cobro.dto';
import { CobroCajaService } from './cobro-caja.service';
import { CobroLectura } from './cobro.lectura';
import { ParaCobrarLectura } from './para-cobrar.lectura';
import { RevisionCobrosService } from './revision-cobros.service';
import { sesionDeCobros } from './sesion-cobros';

const COBRAR = 'CAJA.COBRO.REGISTRAR';

/** Cobrar en ventanilla. Quien cobra solo ve lo suyo y al alumno que atiende. */
@ApiTags('caja')
@ApiCookieAuth()
@Controller('caja')
export class CobrosCajaController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly paraCobrar: ParaCobrarLectura,
    private readonly cobros: CobroCajaService,
    private readonly lectura: CobroLectura,
    private readonly revision: RevisionCobrosService,
    private readonly rebajas: RebajasService,
  ) {}

  @Get('cobrar/alumnos')
  @RequirePermission(COBRAR)
  buscar(@Query('buscar') buscar?: string) {
    return this.paraCobrar.buscar(buscar);
  }

  @Get('cobrar/alumnos/:id')
  @RequirePermission(COBRAR)
  alumno(@Param('id') id: string) {
    return this.paraCobrar.alumno(id);
  }

  @Post('cobros/previa')
  @HttpCode(200)
  @RequirePermission(COBRAR)
  async previa(@Req() { user }: Request, @Body(cuerpo(CobroCajaDto)) datos: Readonly<CobroCajaDto>) {
    return this.cobros.previa(await sesionDeCobros(this.dataSource, user), datos);
  }

  @Post('cobros')
  @RequirePermission(COBRAR)
  async registrar(
    @Req() { user }: Request,
    @Body(cuerpo(CobroCajaDto)) datos: Readonly<CobroCajaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cobros.registrar(await sesionDeCobros(this.dataSource, user), datos, solicitud);
  }

  @Get('cobros')
  @SoloLoMio('CAJA.COBRO.VER', 'persona')
  async listar(
    @Req() { user }: Request,
    @Alcance() { idPersona }: AlcancePersona,
    @Query() query: Record<string, unknown>,
  ) {
    return this.lectura.listar(this.dataSource, await sesionDeCobros(this.dataSource, user), String(idPersona), query);
  }

  /** El recibo. */
  @Get('cobros/:id')
  @SoloLoMio('CAJA.COBRO.VER', 'persona')
  async uno(@Req() { user }: Request, @Param('id') id: string) {
    const sesion = await sesionDeCobros(this.dataSource, user);
    return this.lectura.recibo(this.dataSource, { ...sesion, veTodos: false }, id);
  }

  @Post('cobros/:id/corregir')
  @HttpCode(200)
  @RequirePermission(COBRAR)
  async corregir(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(CorregirCobroDto)) datos: Readonly<CorregirCobroDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cobros.corregir(await sesionDeCobros(this.dataSource, user), id, datos, solicitud);
  }

  /** Lo propio y antes del check. Con el check dado, contabilidad. */
  @Post('cobros/:id/anular')
  @HttpCode(200)
  @RequirePermission(COBRAR)
  async anular(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(AnularCobroPropioDto)) datos: Readonly<AnularCobroPropioDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.revision.anularPropio(await sesionDeCobros(this.dataSource, user), id, datos, solicitud);
  }

  /** Una rebaja sola, sin cobrar nada. */
  @Post('rebajas')
  @RequirePermission(COBRAR)
  async rebajar(
    @Req() { user }: Request,
    @Body(cuerpo(RebajarDto)) datos: Readonly<RebajarDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.rebajas.registrar(await sesionDeCobros(this.dataSource, user), datos, solicitud);
  }
}
