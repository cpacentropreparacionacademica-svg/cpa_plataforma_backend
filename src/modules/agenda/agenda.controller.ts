import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { Idempotente } from '../../common/idempotencia/idempotencia.decorator';
import type { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import {
  CambiarCitaAgendaDto,
  CambiosCitaAgendaDto,
  CancelarCitaDto,
  ReprogramarCitaAgendaDto,
  RevisarCitaAgendaDto,
} from './dto/citas.dto';
import { cuerpo } from './dto/cuerpo.pipe';
import {
  BorradorCierreDto,
  CerrarAgendaDto,
  CorregirAgendaDto,
  IniciarAgendaDto,
  NadieVinoAgendaDto,
  RegistrarDictadaDto,
  VolverAProgramadaDto,
} from './dto/dictado.dto';
import { DescuentoDto, ResolverRebajaDto } from './dto/rebajas.dto';
import { AgendaConsultaService } from './servicios/agenda-consulta.service';
import { CambiarCitasService } from './servicios/cambiar-citas.service';
import { CancelarCitasService } from './servicios/cancelar-citas.service';
import { CierreService } from './servicios/cierre.service';
import { CrearCitasService } from './servicios/crear-citas.service';
import { DictadoService } from './servicios/dictado.service';
import { OperacionesService } from './servicios/operaciones.service';
import { ReabrirCitaService } from './servicios/reabrir-cita.service';
import { RebajasService } from './servicios/rebajas.service';
import { RevisarCitaService } from './servicios/revisar-cita.service';
import { SesionAgendaService } from './servicios/sesion-agenda.service';

type Consulta = Record<string, unknown>;

/** El calendario de todos, para coordinación, administración, dirección y contador. */
@ApiTags('agenda')
@ApiCookieAuth()
@Controller('agenda')
export class AgendaController {
  constructor(
    private readonly sesiones: SesionAgendaService,
    private readonly consulta: AgendaConsultaService,
    private readonly altas: CrearCitasService,
    private readonly revisiones: RevisarCitaService,
    private readonly cambios: CambiarCitasService,
    private readonly cancelaciones: CancelarCitasService,
    private readonly operaciones: OperacionesService,
    private readonly dictado: DictadoService,
    private readonly rebajas: RebajasService,
    private readonly cierres: CierreService,
    private readonly reaperturas: ReabrirCitaService,
  ) {}

  @Get('configuracion')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.READ')
  async configuracion(@Req() { user }: Request) {
    return this.consulta.configuracion(await this.sesiones.deAgenda(user));
  }

  @Get('agenda')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.READ')
  async agenda(@Req() { user }: Request, @Query() query: Consulta) {
    return this.consulta.agenda(await this.sesiones.deAgenda(user), query);
  }

  @Get('agenda/cambios')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.READ')
  async novedades(@Req() { user }: Request, @Query() query: Consulta) {
    return this.consulta.cambios(await this.sesiones.deAgenda(user), query);
  }

  @Get('por-regularizar')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.READ')
  async porRegularizar(@Req() { user }: Request) {
    return this.consulta.porRegularizar(await this.sesiones.deAgenda(user));
  }

  @Get('citas/:id')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.READ')
  async cita(@Req() { user }: Request, @Param('id') id: string) {
    return this.consulta.cita(await this.sesiones.deAgenda(user), id);
  }

  @Get('citas/:id/historial')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.READ')
  async historial(@Req() { user }: Request, @Param('id') id: string) {
    return this.consulta.historial(await this.sesiones.deAgenda(user), id);
  }

  @Post('citas/revisar')
  @HttpCode(200)
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.CREATE')
  async revisar(@Req() { user }: Request, @Body(cuerpo(RevisarCitaAgendaDto)) datos: Readonly<RevisarCitaAgendaDto>) {
    return this.revisiones.revisar(await this.sesiones.deAgenda(user), datos);
  }

  @Post('citas')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.CREATE')
  async crear(
    @Req() { user }: Request,
    @Body(cuerpo(CambiosCitaAgendaDto)) datos: Readonly<CambiosCitaAgendaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.altas.crear(await this.sesiones.deAgenda(user), datos, solicitud);
  }

  @Patch('citas/:id')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.UPDATE')
  async cambiar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(CambiarCitaAgendaDto)) datos: Readonly<CambiarCitaAgendaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cambios.cambiar(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }

  @Post('citas/:id/reprogramar')
  @HttpCode(200)
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.UPDATE')
  async reprogramar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(ReprogramarCitaAgendaDto)) datos: Readonly<ReprogramarCitaAgendaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cancelaciones.reprogramar(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }

  @Post('citas/:id/cancelar')
  @HttpCode(200)
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.CANCEL')
  async cancelar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(CancelarCitaDto)) datos: Readonly<CancelarCitaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cancelaciones.cancelar(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }

  @Post('operaciones/:id/deshacer')
  @HttpCode(200)
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.UPDATE')
  async deshacer(@Req() { user }: Request, @Param('id') id: string, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.operaciones.deshacer(await this.sesiones.deAgenda(user), id, solicitud);
  }

  @Post('citas/:id/iniciar')
  @HttpCode(200)
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.DICTAR_POR_TUTOR')
  async iniciar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(IniciarAgendaDto)) datos: Readonly<IniciarAgendaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.dictado.iniciar(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }

  @Post('citas/:id/nadie-vino')
  @HttpCode(200)
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.DICTAR_POR_TUTOR')
  async nadieVino(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(NadieVinoAgendaDto)) datos: Readonly<NadieVinoAgendaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.dictado.nadieVino(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }

  @Post('citas/:id/cierre')
  @HttpCode(200)
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.DICTAR_POR_TUTOR')
  async abrirCierre(@Req() { user }: Request, @Param('id') id: string, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.cierres.abrir(await this.sesiones.deAgenda(user), id, solicitud);
  }

  @Put('citas/:id/cierre')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.DICTAR_POR_TUTOR')
  async guardarBorrador(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(BorradorCierreDto)) datos: Readonly<BorradorCierreDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cierres.guardarBorrador(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }

  @Post('citas/:id/cerrar')
  @HttpCode(200)
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.DICTAR_POR_TUTOR')
  async cerrar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(CerrarAgendaDto)) datos: Readonly<CerrarAgendaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cierres.cerrar(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }

  @Post('citas/:id/corregir')
  @HttpCode(200)
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.DICTAR_POR_TUTOR')
  async corregir(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(CorregirAgendaDto)) datos: Readonly<CorregirAgendaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cierres.corregir(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }

  @Post('citas/:id/registrar-dictada')
  @HttpCode(200)
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.REGISTRAR_PASADA')
  async registrarDictada(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(RegistrarDictadaDto)) datos: Readonly<RegistrarDictadaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cierres.registrarDictada(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }

  /** Se cerró por error: queda como si no se hubiera cerrado. */
  @Post('citas/:id/volver-a-programada')
  @HttpCode(200)
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.REGISTRAR_PASADA')
  async volverAProgramada(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(VolverAProgramadaDto)) datos: Readonly<VolverAProgramadaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.reaperturas.volver(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }

  /** El precio que se acuerda al agendar. */
  @Put('citas/:id/descuentos')
  @RequirePermission('SERVICIOS_EDUCATIVOS.DESCUENTO.ACORDAR')
  async descontar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(DescuentoDto)) datos: Readonly<DescuentoDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.rebajas.acordar(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }

  /** Lo que pasa del límite: aprobado es descuento; rechazado lo debe el alumno. */
  @Post('citas/:id/rebajas/resolver')
  @HttpCode(200)
  @RequirePermission('SERVICIOS_EDUCATIVOS.DESCUENTO.AUTORIZAR')
  async resolverRebaja(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(ResolverRebajaDto)) datos: Readonly<ResolverRebajaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.rebajas.resolver(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }
}
