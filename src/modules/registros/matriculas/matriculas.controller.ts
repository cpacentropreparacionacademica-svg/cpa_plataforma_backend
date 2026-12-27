import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente, SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { CambioDeGrupoService } from './cambio-de-grupo.service';
import { MatriculasLectura } from './matriculas.lectura';
import { MatriculasService } from './matriculas.service';

type Datos = Record<string, unknown>;
const MATRICULAR = 'SERVICIOS_EDUCATIVOS.INSCRIPCION_CURSO.CREATE';
/** Quien solo mira las ve, sin acciones. */
const VER = 'SERVICIOS_EDUCATIVOS.INSCRIPCION_CURSO.READ';
const AUTORIZAR = 'SERVICIOS_EDUCATIVOS.DESCUENTO.AUTORIZAR';

/** Matrículas y su cobro. */
@ApiTags('registros')
@ApiCookieAuth()
@Controller('registros')
export class MatriculasController {
  constructor(
    private readonly matriculas: MatriculasService,
    private readonly lectura: MatriculasLectura,
    private readonly grupos: CambioDeGrupoService,
  ) {}

  @Post('matricula')
  @RequirePermission(MATRICULAR)
  matricular(@Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.matriculas.matricular(datos, solicitud);
  }

  /** Lo que la pantalla necesita para cobrar: motivos, límite, cajas y saldo a favor del alumno. */
  @Get('matricula/opciones')
  @RequirePermission(MATRICULAR)
  opciones(
    @Query('id_estudiante') idEstudiante: unknown,
    @Query('id_curso_version') idCurso: unknown,
    @Idempotente() { idUsuario }: SolicitudIdempotente,
  ) {
    return this.lectura.opciones(String(idUsuario), idEstudiante, idCurso);
  }

  @Get('matriculas')
  @RequirePermission(VER)
  listar(@Query() query: Datos, @Idempotente() { idUsuario }: SolicitudIdempotente) {
    return this.lectura.listar(String(idUsuario), query);
  }

  @Get('matriculas/:id')
  @RequirePermission(VER)
  una(@Param('id') id: string, @Idempotente() { idUsuario }: SolicitudIdempotente) {
    return this.lectura.una(String(idUsuario), id);
  }

  @Post('matriculas/:id/cobro')
  @HttpCode(200)
  @RequirePermission(MATRICULAR)
  cobrar(@Param('id') id: string, @Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.matriculas.cobrar(id, datos, solicitud);
  }

  @Post('matriculas/:id/corregir-cobro')
  @HttpCode(200)
  @RequirePermission(MATRICULAR)
  corregir(@Param('id') id: string, @Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.matriculas.corregir(id, datos, solicitud);
  }

  @Post('matriculas/:id/sin-cobro')
  @HttpCode(200)
  @RequirePermission(AUTORIZAR)
  noCobrar(@Param('id') id: string, @Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.matriculas.noCobrar(id, datos, solicitud);
  }

  @Post('matriculas/:id/rebaja')
  @HttpCode(200)
  @RequirePermission(AUTORIZAR)
  resolverRebaja(@Param('id') id: string, @Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.matriculas.resolverRebaja(id, datos, solicitud);
  }

  @Post('matriculas/:id/anular')
  @HttpCode(200)
  @RequirePermission(MATRICULAR)
  anular(@Param('id') id: string, @Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.matriculas.anular(id, datos, solicitud);
  }

  @Post('matriculas/:id/cambiar-grupo')
  @HttpCode(200)
  @RequirePermission(MATRICULAR)
  cambiarDeGrupo(@Param('id') id: string, @Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.grupos.cambiar(id, datos, solicitud);
  }

  @Post('matriculas/:id/baja')
  @HttpCode(200)
  @RequirePermission(MATRICULAR)
  darDeBaja(@Param('id') id: string, @Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.matriculas.darDeBaja(id, datos, solicitud);
  }
}

/** El contador anula desde el cobro: no matricula, pero solo contabilidad deshace lo que ya está en los libros. */
@ApiTags('cobros')
@ApiCookieAuth()
@Controller('contabilidad/declaraciones')
export class AnularMatriculaController {
  constructor(private readonly matriculas: MatriculasService) {}

  @Post(':id/anular-matricula')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.TRANSACCION.REVERT')
  anular(@Param('id') id: string, @Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.matriculas.anularDesdeCobro(id, datos, solicitud);
  }
}
