import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { Idempotente } from '../../common/idempotencia/idempotencia.decorator';
import type { SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import type { AlcanceTutor } from '../../common/propiedad/alcance-tutor';
import { Alcance, SoloLoMio } from '../../common/propiedad/solo-lo-mio.decorator';
import {
  CambiarCitaTutorDto,
  CambiosCitaTutorDto,
  CancelarCitaDto,
  ReprogramarCitaTutorDto,
  RevisarCitaTutorDto,
} from './dto/citas.dto';
import { cuerpo } from './dto/cuerpo.pipe';
import { noEncontrado } from './agenda.errores';
import { BorradorCierreDto, CerrarTutorDto, CorregirTutorDto, IniciarTutorDto } from './dto/dictado.dto';
import { BloqueoTutorDto, DisponibilidadTutorDto } from './dto/disponibilidad.dto';
import { DescuentoDto } from './dto/rebajas.dto';
import { AgendaConsultaService } from './servicios/agenda-consulta.service';
import { CambiarCitasService } from './servicios/cambiar-citas.service';
import { CancelarCitasService } from './servicios/cancelar-citas.service';
import { CierreService } from './servicios/cierre.service';
import { CrearCitasService } from './servicios/crear-citas.service';
import { DictadoService } from './servicios/dictado.service';
import { DisponibilidadService } from './servicios/disponibilidad.service';
import { OperacionesService } from './servicios/operaciones.service';
import { RebajasService } from './servicios/rebajas.service';
import { RevisarCitaService } from './servicios/revisar-cita.service';
import { SesionAgendaService } from './servicios/sesion-agenda.service';

type Consulta = Record<string, unknown>;

/** El calendario del tutor: solo lo suyo. Mismas formas que `/api/agenda`. */
@ApiTags('tutor')
@ApiCookieAuth()
@Controller('tutor')
export class MiCalendarioController {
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
    private readonly disponibilidad: DisponibilidadService,
  ) {}

  @Get('configuracion')
  @SoloLoMio('TUTORIA.CITAS.VER')
  async configuracion(@Req() { user }: Request, @Alcance() alcance: AlcanceTutor) {
    return this.consulta.configuracion(await this.sesiones.deTutor(user, alcance));
  }

  @Get('agenda')
  @SoloLoMio('TUTORIA.CITAS.VER')
  async agenda(@Req() { user }: Request, @Alcance() alcance: AlcanceTutor, @Query() query: Consulta) {
    return this.consulta.agenda(await this.sesiones.deTutor(user, alcance), query);
  }

  @Get('agenda/cambios')
  @SoloLoMio('TUTORIA.CITAS.VER')
  async novedades(@Req() { user }: Request, @Alcance() alcance: AlcanceTutor, @Query() query: Consulta) {
    return this.consulta.cambios(await this.sesiones.deTutor(user, alcance), query);
  }

  @Get('por-regularizar')
  @SoloLoMio('TUTORIA.CITAS.VER')
  async porRegularizar(@Req() { user }: Request, @Alcance() alcance: AlcanceTutor) {
    return this.consulta.porRegularizar(await this.sesiones.deTutor(user, alcance));
  }

  @Get('citas/:id')
  @SoloLoMio('TUTORIA.CITAS.VER')
  async cita(@Req() { user }: Request, @Alcance() alcance: AlcanceTutor, @Param('id') id: string) {
    return this.consulta.cita(await this.sesiones.deTutor(user, alcance), id);
  }

  @Get('citas/:id/historial')
  @SoloLoMio('TUTORIA.CITAS.VER')
  async historial(@Req() { user }: Request, @Alcance() alcance: AlcanceTutor, @Param('id') id: string) {
    return this.consulta.historial(await this.sesiones.deTutor(user, alcance), id);
  }

  @Post('citas/revisar')
  @HttpCode(200)
  @SoloLoMio('TUTORIA.CITAS.CREAR')
  async revisar(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Body(cuerpo(RevisarCitaTutorDto)) datos: Readonly<RevisarCitaTutorDto>,
  ) {
    return this.revisiones.revisar(await this.sesiones.deTutor(user, alcance), datos);
  }

  @Post('citas')
  @SoloLoMio('TUTORIA.CITAS.CREAR')
  async crear(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Body(cuerpo(CambiosCitaTutorDto)) datos: Readonly<CambiosCitaTutorDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.altas.crear(await this.sesiones.deTutor(user, alcance), datos, solicitud);
  }

  @Patch('citas/:id')
  @SoloLoMio('TUTORIA.CITAS.EDITAR')
  async cambiar(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Param('id') id: string,
    @Body(cuerpo(CambiarCitaTutorDto)) datos: Readonly<CambiarCitaTutorDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cambios.cambiar(await this.sesiones.deTutor(user, alcance), id, datos, solicitud);
  }

  @Post('citas/:id/reprogramar')
  @HttpCode(200)
  @SoloLoMio('TUTORIA.CITAS.EDITAR')
  async reprogramar(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Param('id') id: string,
    @Body(cuerpo(ReprogramarCitaTutorDto)) datos: Readonly<ReprogramarCitaTutorDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cancelaciones.reprogramar(await this.sesiones.deTutor(user, alcance), id, datos, solicitud);
  }

  @Post('citas/:id/cancelar')
  @HttpCode(200)
  @SoloLoMio('TUTORIA.CITAS.CANCELAR')
  async cancelar(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Param('id') id: string,
    @Body(cuerpo(CancelarCitaDto)) datos: Readonly<CancelarCitaDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cancelaciones.cancelar(await this.sesiones.deTutor(user, alcance), id, datos, solicitud);
  }

  @Post('operaciones/:id/deshacer')
  @HttpCode(200)
  @SoloLoMio('TUTORIA.CITAS.EDITAR')
  async deshacer(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Param('id') id: string,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.operaciones.deshacer(await this.sesiones.deTutor(user, alcance), id, solicitud);
  }

  @Post('citas/:id/iniciar')
  @HttpCode(200)
  @SoloLoMio('TUTORIA.CITAS.DICTAR')
  async iniciar(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Param('id') id: string,
    @Body(cuerpo(IniciarTutorDto)) datos: Readonly<IniciarTutorDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.dictado.iniciar(await this.sesiones.deTutor(user, alcance), id, datos, solicitud);
  }

  @Post('citas/:id/nadie-vino')
  @HttpCode(200)
  @SoloLoMio('TUTORIA.CITAS.DICTAR')
  async nadieVino(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Param('id') id: string,
    @Body(cuerpo(IniciarTutorDto)) datos: Readonly<IniciarTutorDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.dictado.nadieVino(await this.sesiones.deTutor(user, alcance), id, datos, solicitud);
  }

  @Post('citas/:id/cierre')
  @HttpCode(200)
  @SoloLoMio('TUTORIA.CITAS.DICTAR')
  async abrirCierre(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Param('id') id: string,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cierres.abrir(await this.sesiones.deTutor(user, alcance), id, solicitud);
  }

  @Put('citas/:id/cierre')
  @SoloLoMio('TUTORIA.CITAS.DICTAR')
  async guardarBorrador(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Param('id') id: string,
    @Body(cuerpo(BorradorCierreDto)) datos: Readonly<BorradorCierreDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cierres.guardarBorrador(await this.sesiones.deTutor(user, alcance), id, datos, solicitud);
  }

  @Post('citas/:id/cerrar')
  @HttpCode(200)
  @SoloLoMio('TUTORIA.CITAS.DICTAR')
  async cerrar(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Param('id') id: string,
    @Body(cuerpo(CerrarTutorDto)) datos: Readonly<CerrarTutorDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cierres.cerrar(await this.sesiones.deTutor(user, alcance), id, datos, solicitud);
  }

  @Post('citas/:id/corregir')
  @HttpCode(200)
  @SoloLoMio('TUTORIA.CITAS.DICTAR')
  async corregir(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Param('id') id: string,
    @Body(cuerpo(CorregirTutorDto)) datos: Readonly<CorregirTutorDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cierres.corregir(await this.sesiones.deTutor(user, alcance), id, datos, solicitud);
  }

  @Put('citas/:id/descuentos')
  @SoloLoMio('TUTORIA.CITAS.DICTAR')
  async acordarPrecio(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Param('id') id: string,
    @Body(cuerpo(DescuentoDto)) datos: Readonly<DescuentoDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.rebajas.acordar(await this.sesiones.deTutor(user, alcance), id, datos, solicitud);
  }

  @Get('disponibilidad')
  @SoloLoMio('TUTORIA.CITAS.VER')
  async verDisponibilidad(@Req() { user }: Request, @Alcance() alcance: AlcanceTutor) {
    return this.disponibilidad.ver(await this.sesiones.deTutor(user, alcance), undefined);
  }

  @Put('disponibilidad')
  @SoloLoMio('TUTORIA.DISPONIBILIDAD.EDITAR')
  async guardarDisponibilidad(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Body(cuerpo(DisponibilidadTutorDto)) datos: Readonly<DisponibilidadTutorDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.disponibilidad.guardar(await this.sesiones.deTutor(user, alcance), datos, solicitud);
  }

  @Get('bloqueos')
  @SoloLoMio('TUTORIA.CITAS.VER')
  async bloqueos(@Req() { user }: Request, @Alcance() alcance: AlcanceTutor, @Query() query: Consulta) {
    return this.consulta.bloqueos(await this.sesiones.deTutor(user, alcance), query);
  }

  @Post('bloqueos')
  @SoloLoMio('TUTORIA.DISPONIBILIDAD.EDITAR')
  async bloquear(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Body(cuerpo(BloqueoTutorDto)) datos: Readonly<BloqueoTutorDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    if (datos.id_recurso && datos.id_recurso !== alcance.idTutor)
      throw noEncontrado('Solo puedes bloquear tu propio tiempo.');
    const mio = { ...datos, tipo: 'TUTOR' as const, id_recurso: alcance.idTutor };
    return this.disponibilidad.bloquear(await this.sesiones.deTutor(user, alcance), mio, solicitud);
  }

  @Delete('bloqueos/:id')
  @HttpCode(204)
  @SoloLoMio('TUTORIA.DISPONIBILIDAD.EDITAR')
  async quitarBloqueo(
    @Req() { user }: Request,
    @Alcance() alcance: AlcanceTutor,
    @Param('id') id: string,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.disponibilidad.quitarBloqueo(await this.sesiones.deTutor(user, alcance), id, solicitud);
  }
}
