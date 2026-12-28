import { Body, Controller, Get, HttpCode, Param, Post, Put, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { DataSource } from 'typeorm';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { AlcanceTutor } from '../../../common/propiedad/alcance-tutor';
import { Alcance, SoloLoMio } from '../../../common/propiedad/solo-lo-mio.decorator';
import { RegistrarAsistenciaDto } from '../../tutoria/dto';
import { cuerpo } from '../dto/cuerpo.pipe';
import { SesionAgendaService } from '../servicios/sesion-agenda.service';
import { AsistenciaDeSesionService } from './asistencia-de-sesion.service';
import { CambiarSesionesService } from './cambiar-sesiones.service';
import { CambiarSesionDto, CancelarSesionDto, TutorEstuvoDto } from './dto';
import { GrupoSiguienteService } from './grupo-siguiente.service';
import { RepetirCursoService } from './repetir-curso.service';
import { SesionCursoLectura } from './sesion-curso.lectura';
import { TutorEstuvoService } from './tutor-estuvo.service';

const CAMBIAR = 'SERVICIOS_EDUCATIVOS.CLASE_CURSO.UPDATE';

/** Los cursos en el calendario: su ficha, quién vino y cómo se repiten. */
@ApiTags('agenda')
@ApiCookieAuth()
@Controller()
export class CursosCalendarioController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly sesiones: SesionAgendaService,
    private readonly lectura: SesionCursoLectura,
    private readonly asistencia: AsistenciaDeSesionService,
    private readonly cambios: CambiarSesionesService,
    private readonly repeticiones: RepetirCursoService,
    private readonly siguientes: GrupoSiguienteService,
    private readonly presencia: TutorEstuvoService,
  ) {}

  @Get('tutor/cursos/sesiones/:id')
  @SoloLoMio('TUTORIA.CITAS.VER')
  async mia(@Req() { user }: Request, @Alcance() alcance: AlcanceTutor, @Param('id') id: string) {
    return this.lectura.una(this.dataSource, await this.sesiones.deTutor(user, alcance), id);
  }

  @Get('agenda/cursos/sesiones/:id')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.READ')
  async una(@Req() { user }: Request, @Param('id') id: string) {
    return this.lectura.una(this.dataSource, await this.sesiones.deAgenda(user), id);
  }

  @Put('agenda/cursos/sesiones/:id/asistencia')
  @RequirePermission('SERVICIOS_EDUCATIVOS.ASISTENCIA_CLASE_CURSO.UPDATE')
  async anotar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(RegistrarAsistenciaDto)) { asistencias }: Readonly<RegistrarAsistenciaDto>,
  ) {
    return this.asistencia.anotar(await this.sesiones.deAgenda(user), id, asistencias);
  }

  @Post('agenda/cursos/sesiones/:id/revisar')
  @HttpCode(200)
  @RequirePermission(CAMBIAR)
  async revisar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(CambiarSesionDto)) datos: Readonly<CambiarSesionDto>,
  ) {
    return this.cambios.revisar(await this.sesiones.deAgenda(user), id, datos);
  }

  @Post('agenda/cursos/sesiones/:id/cambiar')
  @HttpCode(200)
  @RequirePermission(CAMBIAR)
  async cambiar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(CambiarSesionDto)) datos: Readonly<CambiarSesionDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cambios.cambiar(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }

  @Post('agenda/cursos/sesiones/:id/cancelar')
  @HttpCode(200)
  @RequirePermission(CAMBIAR)
  async cancelar(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(CancelarSesionDto)) datos: Readonly<CancelarSesionDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cambios.cancelar(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }

  /** No vino ningún alumno: falta decir si el tutor estuvo, para pagarle. */
  @Get('agenda/cursos/sin-alumnos')
  @RequirePermission(CAMBIAR)
  async sinAlumnos(@Req() { user }: Request) {
    return this.presencia.pendientes(await this.sesiones.deAgenda(user));
  }

  @Post('agenda/cursos/sesiones/:id/tutor-estuvo')
  @HttpCode(200)
  @RequirePermission(CAMBIAR)
  async tutorEstuvo(
    @Req() { user }: Request,
    @Param('id') id: string,
    @Body(cuerpo(TutorEstuvoDto)) datos: Readonly<TutorEstuvoDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.presencia.anotar(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }

  @Get('agenda/cursos/por-terminar')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.READ')
  porTerminar() {
    return this.siguientes.porTerminar();
  }

  @Post('agenda/cursos/:idCurso/no-repetir')
  @HttpCode(200)
  @RequirePermission('SERVICIOS_EDUCATIVOS.CURSO_VERSION.UPDATE')
  async noRepetir(
    @Req() { user }: Request,
    @Param('idCurso') id: string,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.siguientes.noRepetir(await this.sesiones.deAgenda(user), id, solicitud);
  }

  @Post('agenda/cursos/:idCurso/repeticion/revisar')
  @HttpCode(200)
  @RequirePermission(CAMBIAR)
  async revisarRepeticion(
    @Req() { user }: Request,
    @Param('idCurso') id: string,
    @Body() datos: Record<string, unknown>,
  ) {
    return this.repeticiones.revisar(await this.sesiones.deAgenda(user), id, datos);
  }

  @Post('agenda/cursos/:idCurso/repeticion')
  @HttpCode(200)
  @RequirePermission(CAMBIAR)
  async repetir(
    @Req() { user }: Request,
    @Param('idCurso') id: string,
    @Body() datos: Record<string, unknown>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.repeticiones.repetir(await this.sesiones.deAgenda(user), id, datos, solicitud);
  }
}
