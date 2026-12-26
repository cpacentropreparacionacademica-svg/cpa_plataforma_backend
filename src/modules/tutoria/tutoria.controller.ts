import { Body, Controller, Get, Param, Put, Query, Res } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import type { AlcanceTutor } from '../../common/propiedad/alcance-tutor';
import { RecursoPropioService } from '../../common/propiedad/recurso-propio.service';
import { Alcance, SoloLoMio } from '../../common/propiedad/solo-lo-mio.decorator';
import { hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { ReportesCobrosService } from '../cobros/reportes/reportes.service';
import { RegistrarAsistenciaDto } from './dto';
import { MIS_CLASES, MIS_CLASES_CURSO, MIS_ESTUDIANTES, MIS_HORARIOS, MIS_PAGOS } from './recursos-propios';
import { TutoriaService } from './tutoria.service';

type Consulta = Record<string, unknown>;

/** El portal del tutor. Ninguna ruta recibe de quién son los datos: lo dice la sesión. */
@ApiTags('tutor')
@ApiCookieAuth()
@Controller('tutor')
export class TutoriaController {
  constructor(
    private readonly propios: RecursoPropioService,
    private readonly tutoria: TutoriaService,
    private readonly cobros: ReportesCobrosService,
  ) {}

  @Get('resumen')
  @SoloLoMio('TUTORIA.CLASES.VER')
  resumen(@Alcance() alcance: AlcanceTutor) {
    return this.tutoria.resumen(alcance);
  }

  @Get('clases')
  @SoloLoMio('TUTORIA.CLASES.VER')
  clases(@Alcance() alcance: AlcanceTutor, @Query() query: Consulta) {
    return this.propios.listar(MIS_CLASES, alcance, query);
  }

  @Get('clases/exportar')
  @SoloLoMio('TUTORIA.CLASES.VER')
  async exportarClases(@Alcance() alcance: AlcanceTutor, @Query() query: Consulta, @Res() response: Response) {
    const csv = await this.propios.exportarCsv(MIS_CLASES, alcance, query);
    response.attachment(`mis-clases-${hoyLaPaz()}.csv`).type('text/csv; charset=utf-8').send(csv);
  }

  @Get('clases/:id')
  @SoloLoMio('TUTORIA.CLASES.VER')
  clase(@Alcance() alcance: AlcanceTutor, @Param('id') id: string) {
    return this.propios.obtener(MIS_CLASES, alcance, id);
  }

  @Put('clases/:id/cerrar')
  @SoloLoMio('TUTORIA.CLASES.CERRAR')
  cerrarClase(@Alcance() alcance: AlcanceTutor, @Param('id') id: string) {
    return this.tutoria.cerrarClase(alcance, id);
  }

  @Get('clases-curso')
  @SoloLoMio('TUTORIA.CLASES.VER')
  clasesCurso(@Alcance() alcance: AlcanceTutor, @Query() query: Consulta) {
    return this.propios.listar(MIS_CLASES_CURSO, alcance, query);
  }

  @Get('clases-curso/:id')
  @SoloLoMio('TUTORIA.CLASES.VER')
  claseCurso(@Alcance() alcance: AlcanceTutor, @Param('id') id: string) {
    return this.propios.obtener(MIS_CLASES_CURSO, alcance, id);
  }

  @Get('clases-curso/:id/asistencia')
  @SoloLoMio('TUTORIA.CLASES.VER')
  asistencia(@Alcance() alcance: AlcanceTutor, @Param('id') id: string) {
    return this.tutoria.asistencia(alcance, id);
  }

  @Put('clases-curso/:id/asistencia')
  @SoloLoMio('TUTORIA.ASISTENCIA.REGISTRAR')
  registrarAsistencia(
    @Alcance() alcance: AlcanceTutor,
    @Param('id') id: string,
    @Body() { asistencias }: RegistrarAsistenciaDto,
  ) {
    return this.tutoria.registrarAsistencia(alcance, id, asistencias);
  }

  @Get('horarios')
  @SoloLoMio('TUTORIA.HORARIOS.VER')
  horarios(@Alcance() alcance: AlcanceTutor, @Query() query: Consulta) {
    return this.propios.listar(MIS_HORARIOS, alcance, query);
  }

  @Get('horarios/:id')
  @SoloLoMio('TUTORIA.HORARIOS.VER')
  horario(@Alcance() alcance: AlcanceTutor, @Param('id') id: string) {
    return this.propios.obtener(MIS_HORARIOS, alcance, id);
  }

  @Get('estudiantes')
  @SoloLoMio('TUTORIA.ESTUDIANTES.VER')
  estudiantes(@Alcance() alcance: AlcanceTutor, @Query() query: Consulta) {
    return this.propios.listar(MIS_ESTUDIANTES, alcance, query);
  }

  @Get('estudiantes/:id')
  @SoloLoMio('TUTORIA.ESTUDIANTES.VER')
  estudiante(@Alcance() alcance: AlcanceTutor, @Param('id') id: string) {
    return this.propios.obtener(MIS_ESTUDIANTES, alcance, id);
  }

  /** Lo que cobró en efectivo y todavía no entregó, clase por clase. */
  @Get('efectivo')
  @SoloLoMio('TUTORIA.EFECTIVO.VER')
  efectivo(@Alcance() alcance: AlcanceTutor) {
    return this.cobros.rendicionDe(String(alcance.idTutor));
  }

  @Get('pagos')
  @SoloLoMio('TUTORIA.PAGOS.VER')
  pagos(@Alcance() alcance: AlcanceTutor, @Query() query: Consulta) {
    return this.propios.listar(MIS_PAGOS, alcance, query);
  }

  @Get('pagos/:id')
  @SoloLoMio('TUTORIA.PAGOS.VER')
  pago(@Alcance() alcance: AlcanceTutor, @Param('id') id: string) {
    return this.tutoria.pago(alcance, id);
  }
}
