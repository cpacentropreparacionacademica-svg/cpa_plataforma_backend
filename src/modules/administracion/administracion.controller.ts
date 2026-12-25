import { Body, Controller, Get, Param, Patch, Post, Put, Query, Req, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import { Request } from 'express';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { ResourceModuleName } from '../../common/decorators/resource-module.decorator';
import { CrudService } from '../shared-crud/crud.service';
import { Idempotente, SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { AdministracionLifecycleService } from './administracion-lifecycle.service';
import { PagoEmpleadoService } from './pago-empleado.service';

@ApiTags('administracion')
@ApiCookieAuth()
@ResourceModuleName('administracion')
@Controller('administracion')
export class AdministracionController {
  constructor(
    private readonly crud: CrudService,
    private readonly lifecycle: AdministracionLifecycleService,
    private readonly pagos: PagoEmpleadoService,
  ) {}

  @Post('empleado-registro-pago/registrar')
  @RequirePermission('ADMINISTRACION.EMPLEADO_REGISTRO_PAGO.CREATE')
  registrarPagoEmpleado(@Body() body: Record<string, unknown>, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.pagos.registrar(body, solicitud);
  }


  @Post('empleado/registrar')
  @RequirePermission('ADMINISTRACION.EMPLEADO.REGISTRAR')
  registrarEmpleado(@Body() body: Record<string, unknown>, @Req() request: Request) {
    return this.lifecycle.registrarEmpleado(body, request.user?.idPersona);
  }

  @Post(':resourcePath/batch/validate')
  @UseInterceptors(AnyFilesInterceptor())
  validateBatchImport(
    @Param('resourcePath') resourcePath: string,
    @UploadedFiles() files: Array<{ buffer: Buffer; originalname?: string; mimetype?: string; size?: number }> | undefined,
    @Body() body: Record<string, unknown>,
  ) {
    return this.crud.validateImportBatch('administracion', resourcePath, { body, files });
  }

  @Post(':resourcePath/batch/process')
  @UseInterceptors(AnyFilesInterceptor())
  processBatchImport(
    @Param('resourcePath') resourcePath: string,
    @UploadedFiles() files: Array<{ buffer: Buffer; originalname?: string; mimetype?: string; size?: number }> | undefined,
    @Body() body: Record<string, unknown>,
    @Req() request: Request,
  ) {
    return this.crud.processImportBatch('administracion', resourcePath, { body, files }, request.user?.idPersona);
  }

  @Post(':resourcePath/batch')
  createBatch(
    @Param('resourcePath') resourcePath: string,
    @Body() body: unknown,
    @Req() request: Request,
  ) {
    return this.crud.createBatch('administracion', resourcePath, body, request.user?.idPersona);
  }

  @Put(':resourcePath/batch')
  updateBatch(
    @Param('resourcePath') resourcePath: string,
    @Body() body: unknown,
    @Req() request: Request,
  ) {
    return this.crud.updateBatch('administracion', resourcePath, body, request.user?.idPersona);
  }

  @Patch(':resourcePath/batch')
  patchBatch(
    @Param('resourcePath') resourcePath: string,
    @Body() body: unknown,
    @Req() request: Request,
  ) {
    return this.crud.updateBatch('administracion', resourcePath, body, request.user?.idPersona);
  }

  @Post(':resourcePath')
  create(
    @Param('resourcePath') resourcePath: string,
    @Body() body: Record<string, unknown>,
    @Req() request: Request,
  ) {
    return this.crud.create('administracion', resourcePath, body, request.user?.idPersona);
  }

  @Get(':resourcePath')
  list(@Param('resourcePath') resourcePath: string, @Query() query: Record<string, unknown>) {
    return this.crud.list('administracion', resourcePath, query);
  }

  @Get(':resourcePath/:id')
  get(@Param('resourcePath') resourcePath: string, @Param('id') id: string) {
    return this.crud.get('administracion', resourcePath, [id]);
  }

  @Get(':resourcePath/:id1/:id2')
  getComposite(@Param('resourcePath') resourcePath: string, @Param('id1') id1: string, @Param('id2') id2: string) {
    return this.crud.get('administracion', resourcePath, [id1, id2]);
  }

  @Put(':resourcePath/:id')
  update(
    @Param('resourcePath') resourcePath: string,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
    @Req() request: Request,
  ) {
    return this.crud.update('administracion', resourcePath, [id], body, request.user?.idPersona);
  }

  @Put(':resourcePath/:id1/:id2')
  updateComposite(
    @Param('resourcePath') resourcePath: string,
    @Param('id1') id1: string,
    @Param('id2') id2: string,
    @Body() body: Record<string, unknown>,
    @Req() request: Request,
  ) {
    return this.crud.update('administracion', resourcePath, [id1, id2], body, request.user?.idPersona);
  }

  @Patch(':resourcePath/:id')
  patch(
    @Param('resourcePath') resourcePath: string,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
    @Req() request: Request,
  ) {
    return this.crud.update('administracion', resourcePath, [id], body, request.user?.idPersona);
  }

  @Patch(':resourcePath/:id1/:id2')
  patchComposite(
    @Param('resourcePath') resourcePath: string,
    @Param('id1') id1: string,
    @Param('id2') id2: string,
    @Body() body: Record<string, unknown>,
    @Req() request: Request,
  ) {
    return this.crud.update('administracion', resourcePath, [id1, id2], body, request.user?.idPersona);
  }
}
