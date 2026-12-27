import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { Idempotente } from '../../common/idempotencia/idempotencia.decorator';
import type { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { cuerpo } from './dto/cuerpo.pipe';
import {
  BloqueoAgendaDto,
  DisponibilidadAgendaDto,
  FeriadoDto,
  RangoDto,
  SuspenderDto,
} from './dto/disponibilidad.dto';
import { AgendaConsultaService } from './servicios/agenda-consulta.service';
import { DisponibilidadService } from './servicios/disponibilidad.service';
import { SesionAgendaService } from './servicios/sesion-agenda.service';
import { SuspensionesService } from './servicios/suspensiones.service';

type Consulta = Record<string, unknown>;

/** Lo que rodea a las citas: horarios de los tutores, bloqueos, feriados y listas. */
@ApiTags('agenda')
@ApiCookieAuth()
@Controller('agenda')
export class AgendaFondoController {
  constructor(
    private readonly sesiones: SesionAgendaService,
    private readonly consulta: AgendaConsultaService,
    private readonly disponibilidad: DisponibilidadService,
    private readonly suspensiones: SuspensionesService,
  ) {}

  @Get('disponibilidad')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.READ')
  async verDisponibilidad(@Req() { user }: Request, @Query('id_tutor') idTutor?: string) {
    return this.disponibilidad.ver(await this.sesiones.deAgenda(user), idTutor);
  }

  @Put('disponibilidad')
  @RequirePermission('SERVICIOS_EDUCATIVOS.DISPONIBILIDAD.UPDATE')
  async guardarDisponibilidad(
    @Req() { user }: Request,
    @Body(cuerpo(DisponibilidadAgendaDto)) datos: Readonly<DisponibilidadAgendaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.disponibilidad.guardar(await this.sesiones.deAgenda(user), datos, solicitud);
  }

  @Get('bloqueos')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.READ')
  async bloqueos(@Req() { user }: Request, @Query() query: Consulta) {
    return this.consulta.bloqueos(await this.sesiones.deAgenda(user), query);
  }

  @Post('bloqueos')
  @RequirePermission('SERVICIOS_EDUCATIVOS.DISPONIBILIDAD.UPDATE')
  async bloquear(
    @Req() { user }: Request,
    @Body(cuerpo(BloqueoAgendaDto)) datos: Readonly<BloqueoAgendaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.disponibilidad.bloquear(await this.sesiones.deAgenda(user), datos, solicitud);
  }

  @Delete('bloqueos/:id')
  @HttpCode(204)
  @RequirePermission('SERVICIOS_EDUCATIVOS.DISPONIBILIDAD.UPDATE')
  async quitarBloqueo(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.disponibilidad.quitarBloqueo(await this.sesiones.deAgenda(user), id, solicitud);
  }

  @Get('estudiantes')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.CREATE')
  async estudiantes(@Req() { user }: Request, @Query() query: Consulta) {
    return this.consulta.estudiantes(await this.sesiones.deAgenda(user), query);
  }

  @Get('choques-previos')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.UPDATE')
  choquesPrevios() {
    return this.consulta.choquesPrevios();
  }

  @Get('feriados')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.READ')
  feriados(@Query('anio') anio?: string) {
    return this.disponibilidad.feriados(anio);
  }

  @Post('feriados')
  @RequirePermission('SERVICIOS_EDUCATIVOS.FERIADO.UPDATE')
  async registrarFeriado(
    @Req() { user }: Request,
    @Body(cuerpo(FeriadoDto)) datos: Readonly<FeriadoDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.disponibilidad.registrarFeriado(await this.sesiones.deAgenda(user), datos, solicitud);
  }

  @Delete('feriados/:id')
  @HttpCode(204)
  @RequirePermission('SERVICIOS_EDUCATIVOS.FERIADO.UPDATE')
  async quitarFeriado(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.disponibilidad.quitarFeriado(await this.sesiones.deAgenda(user), id, solicitud);
  }

  /** Paro o feriado: qué clases y sesiones de curso se cancelarían. */
  @Post('suspensiones/revisar')
  @HttpCode(200)
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.CANCEL')
  revisarSuspension(@Body(cuerpo(RangoDto)) datos: Readonly<RangoDto>) {
    return this.suspensiones.revisar(datos);
  }

  @Post('suspensiones')
  @HttpCode(200)
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.CANCEL')
  async suspender(
    @Req() { user }: Request,
    @Body(cuerpo(SuspenderDto)) datos: Readonly<SuspenderDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.suspensiones.suspender(await this.sesiones.deAgenda(user), datos, solicitud);
  }
}
