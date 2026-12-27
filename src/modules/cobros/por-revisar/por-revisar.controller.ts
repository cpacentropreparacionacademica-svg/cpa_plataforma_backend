import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { DataSource } from 'typeorm';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { cuerpo } from '../../agenda/dto/cuerpo.pipe';
import { CobroEnLibrosService } from '../caja/cobro-en-libros.service';
import { ObservarCobroDto, RevisarCobroDto } from '../caja/cobro.dto';
import { RevisionCobrosService } from '../caja/revision-cobros.service';
import { sesionDeCobros } from '../caja/sesion-cobros';
import { AprobarCastigoDto, ProponerCastigoDto, RechazarCastigoDto } from '../castigos/castigos.dto';
import { CastigosService } from '../castigos/castigos.service';
import { MotivoDto } from '../declaraciones/bandeja.dto';
import { AnularDto } from '../paquetes/salida-de-caja';
import { RechazarRebajaDto, ResolverRebajaDto, RevisarRebajaDto } from '../rebajas/rebajas.dto';
import { RebajasService } from '../rebajas/rebajas.service';
import { CheckService } from './check.service';
import { CheckDto } from './por-revisar.dto';
import { PorRevisarLectura } from './por-revisar.lectura';

const VER = 'CONTABILIDAD.DECLARACION.READ';
const REVISAR = 'CONTABILIDAD.DECLARACION.CONFIRMAR';
const APROBAR_CASTIGO = 'CONTABILIDAD.CASTIGO.APROBAR';
const AUTORIZAR_REBAJA = 'SERVICIOS_EDUCATIVOS.DESCUENTO.AUTORIZAR';

/** Lo que espera a contabilidad y lo que se hace con cada documento. */
@ApiTags('cobros')
@ApiCookieAuth()
@Controller('contabilidad')
export class PorRevisarController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly bandeja: PorRevisarLectura,
    private readonly varios: CheckService,
    private readonly cobros: RevisionCobrosService,
    private readonly enLibros: CobroEnLibrosService,
    private readonly rebajas: RebajasService,
    private readonly castigos: CastigosService,
  ) {}

  @Get('por-revisar')
  @RequirePermission(VER)
  async listar(@Req() { user }: Request, @Query() query: Record<string, unknown>) {
    return this.bandeja.listar(await sesionDeCobros(this.dataSource, user), query);
  }

  /** Entra quien ve la bandeja; qué puede aprobar de cada tipo lo decide su permiso. */
  @Post('por-revisar/check')
  @HttpCode(200)
  @RequirePermission(VER)
  async check(
    @Req() { user }: Request,
    @Body(cuerpo(CheckDto)) datos: Readonly<CheckDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.varios.revisar(await sesionDeCobros(this.dataSource, user), user, datos, solicitud);
  }

  @Get('cobros/:id')
  @RequirePermission(VER)
  async cobro(@Req() { user }: Request, @Param('id') id: string) {
    return this.enLibros.uno(await sesionDeCobros(this.dataSource, user), id);
  }

  @Post('cobros/:id/revisar')
  @HttpCode(200)
  @RequirePermission(REVISAR)
  async revisarCobro(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(RevisarCobroDto)) datos: Readonly<RevisarCobroDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cobros.revisar(await sesionDeCobros(this.dataSource, user), id, datos, solicitud);
  }

  @Post('cobros/:id/observar')
  @HttpCode(200)
  @RequirePermission(REVISAR)
  async observarCobro(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(ObservarCobroDto)) datos: Readonly<ObservarCobroDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cobros.observar(await sesionDeCobros(this.dataSource, user), id, datos, solicitud);
  }

  /** Con el check dado, además hace falta poder revertir asientos. */
  @Post('cobros/:id/anular')
  @HttpCode(200)
  @RequirePermission(REVISAR)
  async anularCobro(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(AnularDto)) datos: Readonly<AnularDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cobros.anular(await sesionDeCobros(this.dataSource, user), id, datos, solicitud);
  }

  @Get('rebajas/:id')
  @RequirePermission(VER)
  async rebaja(@Req() { user }: Request, @Param('id') id: string) {
    return this.rebajas.una(await sesionDeCobros(this.dataSource, user), id);
  }

  @Post('rebajas/:id/aprobar')
  @HttpCode(200)
  @RequirePermission(AUTORIZAR_REBAJA)
  async aprobarRebaja(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(ResolverRebajaDto)) datos: Readonly<ResolverRebajaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.rebajas.aprobar(await sesionDeCobros(this.dataSource, user), id, datos, solicitud);
  }

  /** La que falta autorizar la rechaza quien autoriza; la que espera el check, quien revisa. */
  @Post('rebajas/:id/rechazar')
  @HttpCode(200)
  @RequirePermission(VER)
  async rechazarRebaja(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(RechazarRebajaDto)) datos: Readonly<RechazarRebajaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.rebajas.rechazar(await sesionDeCobros(this.dataSource, user), id, datos, solicitud);
  }

  @Post('rebajas/:id/revisar')
  @HttpCode(200)
  @RequirePermission(REVISAR)
  async revisarRebaja(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(RevisarRebajaDto)) datos: Readonly<RevisarRebajaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.rebajas.revisar(await sesionDeCobros(this.dataSource, user), id, datos, solicitud);
  }

  @Post('rebajas/:id/anular')
  @HttpCode(200)
  @RequirePermission(REVISAR)
  async anularRebaja(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(MotivoDto)) datos: Readonly<MotivoDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.rebajas.anular(await sesionDeCobros(this.dataSource, user), id, datos, solicitud);
  }

  @Get('castigos')
  @RequirePermission('CONTABILIDAD.DEUDA_ALUMNO.READ')
  async listarCastigos(@Req() { user }: Request, @Query() query: Record<string, unknown>) {
    return this.castigos.listar(await sesionDeCobros(this.dataSource, user), query);
  }

  @Get('castigos/:id')
  @RequirePermission('CONTABILIDAD.DEUDA_ALUMNO.READ')
  async castigo(@Req() { user }: Request, @Param('id') id: string) {
    return this.castigos.uno(await sesionDeCobros(this.dataSource, user), id);
  }

  @Post('castigos')
  @RequirePermission('CONTABILIDAD.CASTIGO.PROPONER')
  async proponerCastigo(
    @Req() { user }: Request,
    @Body(cuerpo(ProponerCastigoDto)) datos: Readonly<ProponerCastigoDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.castigos.proponer(await sesionDeCobros(this.dataSource, user), datos, solicitud);
  }

  @Post('castigos/:id/aprobar')
  @HttpCode(200)
  @RequirePermission(APROBAR_CASTIGO)
  async aprobarCastigo(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(AprobarCastigoDto)) datos: Readonly<AprobarCastigoDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.castigos.aprobar(await sesionDeCobros(this.dataSource, user), id, datos, solicitud);
  }

  @Post('castigos/:id/rechazar')
  @HttpCode(200)
  @RequirePermission(APROBAR_CASTIGO)
  async rechazarCastigo(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(RechazarCastigoDto)) datos: Readonly<RechazarCastigoDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.castigos.rechazar(await sesionDeCobros(this.dataSource, user), id, datos, solicitud);
  }
}
