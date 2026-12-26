import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { DataSource } from 'typeorm';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { cuerpo } from '../../agenda/dto/cuerpo.pipe';
import { MotivoDto } from '../declaraciones/bandeja.dto';
import { ReversionService } from '../reversion.service';
import { CursosEnLiquidacion } from './cursos-en-liquidacion';
import {
  AprobarLiquidacionDto,
  CursoPagadoAparteDto,
  PagarLiquidacionDto,
  PeriodoLiquidacionDto,
  PrepararLiquidacionDto,
} from './liquidaciones.dto';
import { LiquidacionesLectura } from './liquidaciones.lectura';
import { LiquidacionesService } from './liquidaciones.service';

@ApiTags('cobros')
@ApiCookieAuth()
@Controller('contabilidad/liquidaciones')
export class LiquidacionesController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly lectura: LiquidacionesLectura,
    private readonly liquidaciones: LiquidacionesService,
    private readonly cursos: CursosEnLiquidacion,
    private readonly reversion: ReversionService,
  ) {}

  @Get()
  @RequirePermission('CONTABILIDAD.PAGO_TUTOR.READ')
  listar(@Query() query: Record<string, unknown>) {
    return this.lectura.listar(this.dataSource, query);
  }

  @Post('previa')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.PAGO_TUTOR.READ')
  previa(@Body(cuerpo(PeriodoLiquidacionDto)) datos: Readonly<PeriodoLiquidacionDto>) {
    return this.liquidaciones.previa(datos);
  }

  /** Horas de curso que ya se pagaron con un ajuste: dejan de estar por pagar. */
  @Post('cursos-pagados')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.LIQUIDACION.GESTIONAR')
  marcarPagadas(
    @Body(cuerpo(CursoPagadoAparteDto)) datos: Readonly<CursoPagadoAparteDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cursos.marcar(String(solicitud.idUsuario), datos, solicitud);
  }

  @Post('cursos-por-pagar')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.LIQUIDACION.GESTIONAR')
  volverAPagar(
    @Body(cuerpo(CursoPagadoAparteDto)) datos: Readonly<CursoPagadoAparteDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cursos.quitar(String(solicitud.idUsuario), datos, solicitud);
  }

  @Get(':id')
  @RequirePermission('CONTABILIDAD.PAGO_TUTOR.READ')
  una(@Param('id') id: string) {
    return this.lectura.una(this.dataSource, id);
  }

  @Post()
  @RequirePermission('CONTABILIDAD.LIQUIDACION.GESTIONAR')
  preparar(
    @Body(cuerpo(PrepararLiquidacionDto)) datos: Readonly<PrepararLiquidacionDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.liquidaciones.preparar(String(solicitud.idUsuario), datos, solicitud);
  }

  @Post(':id/aprobar')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.LIQUIDACION.GESTIONAR')
  aprobar(
    @Param('id') id: string,
    @Body(cuerpo(AprobarLiquidacionDto)) datos: Readonly<AprobarLiquidacionDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.liquidaciones.aprobar(String(solicitud.idUsuario), id, datos, solicitud);
  }

  @Post(':id/pagar')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.LIQUIDACION.GESTIONAR')
  pagar(
    @Param('id') id: string,
    @Body(cuerpo(PagarLiquidacionDto)) datos: Readonly<PagarLiquidacionDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.liquidaciones.pagar(String(solicitud.idUsuario), id, datos, solicitud);
  }

  @Post(':id/anular')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.TRANSACCION.REVERT')
  anular(
    @Param('id') id: string,
    @Body(cuerpo(MotivoDto)) datos: Readonly<MotivoDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.reversion.anularLiquidacion(String(solicitud.idUsuario), id, datos, solicitud);
  }
}
