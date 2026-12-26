import { Controller, Get, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import type { AlcanceTutor } from '../../common/propiedad/alcance-tutor';
import { Alcance, SoloLoMio } from '../../common/propiedad/solo-lo-mio.decorator';
import { AgendaConsultaService } from './servicios/agenda-consulta.service';
import { SesionAgendaService } from './servicios/sesion-agenda.service';

/** Clases de curso que ya pasaron sin asistencia, para el inicio de coordinación y el del tutor. */
@ApiTags('agenda')
@ApiCookieAuth()
@Controller()
export class CursosSinAsistenciaController {
  constructor(
    private readonly sesiones: SesionAgendaService,
    private readonly consulta: AgendaConsultaService,
  ) {}

  @Get('agenda/cursos-sin-asistencia')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CITA.READ')
  async todos(@Req() { user }: Request) {
    return this.consulta.cursosSinAsistencia(await this.sesiones.deAgenda(user));
  }

  @Get('tutor/cursos-sin-asistencia')
  @SoloLoMio('TUTORIA.CITAS.VER')
  async mios(@Req() { user }: Request, @Alcance() alcance: AlcanceTutor) {
    return this.consulta.cursosSinAsistencia(await this.sesiones.deTutor(user, alcance));
  }
}
