import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente, SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { Fila } from '../gestion/gestion.comun';
import { CuentasBancariasService } from './cuentas-bancarias.service';
import { ExtractosService } from './extracto/extractos.service';

const VER = 'CONTABILIDAD.CONCILIACION.READ';
const GESTIONAR = 'CONTABILIDAD.CONCILIACION.GESTIONAR';

/** Cuentas del banco y sus extractos. */
@ApiTags('contabilidad-conciliacion')
@ApiCookieAuth()
@Controller('contabilidad/conciliacion')
export class CuentasBancariasController {
  constructor(
    private readonly cuentas: CuentasBancariasService,
    private readonly extractos: ExtractosService,
  ) {}

  @Get('cuentas')
  @RequirePermission(VER)
  listar() {
    return this.cuentas.listar();
  }

  @Get('cuentas-contables')
  @RequirePermission(VER)
  disponibles() {
    return this.cuentas.disponibles();
  }

  @Post('cuentas')
  @RequirePermission(GESTIONAR)
  crear(@Body() body: Fila, @Req() request: Request) {
    return this.cuentas.crear(body, request.user?.idPersona);
  }

  @Put('cuentas/:id')
  @RequirePermission(GESTIONAR)
  editar(@Param('id') id: string, @Body() body: Fila) {
    return this.cuentas.editar(id, body);
  }

  @Get('cuentas/:id/partidas-iniciales')
  @RequirePermission(VER)
  partidas(@Param('id') id: string, @Query() query: Fila) {
    return this.cuentas.partidas(id, query);
  }

  @Put('cuentas/:id/partidas-iniciales')
  @RequirePermission(GESTIONAR)
  marcarPartidas(@Param('id') id: string, @Body() body: Fila) {
    return this.cuentas.marcarPartidas(id, body);
  }

  @Get('cuentas/:id/extractos')
  @RequirePermission(VER)
  listarExtractos(@Param('id') id: string) {
    return this.extractos.listar(id);
  }

  @Post('cuentas/:id/extractos/previa')
  @HttpCode(200)
  @RequirePermission(GESTIONAR)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(AnyFilesInterceptor())
  previa(@Param('id') id: string, @UploadedFiles() archivos: Express.Multer.File[], @Body() body: Fila) {
    return this.extractos.previa(id, archivos, body);
  }

  @Post('cuentas/:id/extractos')
  @RequirePermission(GESTIONAR)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(AnyFilesInterceptor())
  guardar(
    @Param('id') id: string,
    @UploadedFiles() archivos: Express.Multer.File[],
    @Body() body: Fila,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.extractos.guardar(id, archivos, body, solicitud);
  }

  @Post('extractos/:id/anular')
  @RequirePermission(GESTIONAR)
  anular(@Param('id') id: string, @Body() body: Fila, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.extractos.anular(id, body, solicitud);
  }
}
