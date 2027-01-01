import { Controller, Get, Param, Post, Req, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { ADJUNTO_MAXIMO_BYTES, AdjuntosService } from './adjuntos.service';

/** Las opciones generales de subida solo aceptan planillas: aquí decide el contenido, en el servicio. */
const SUBIDA = {
  limits: { fileSize: ADJUNTO_MAXIMO_BYTES, files: 1, fields: 0, parts: 2 },
  fileFilter: (_request: unknown, _file: unknown, listo: (error: Error | null, acepta: boolean) => void) =>
    listo(null, true),
};

/** Va antes que ContabilidadController, cuyas rutas comodín capturarían `contabilidad/adjuntos`. */
@ApiTags('contabilidad')
@ApiCookieAuth()
@Controller('contabilidad')
export class AdjuntosController {
  constructor(private readonly adjuntos: AdjuntosService) {}

  @Post('adjuntos')
  @RequirePermission('CONTABILIDAD.ARCHIVO.CREATE')
  @UseInterceptors(FileInterceptor('archivo', SUBIDA))
  subir(@UploadedFile() archivo: { buffer: Buffer } | undefined, @Req() request: Request) {
    return this.adjuntos.guardar(archivo?.buffer, request.user?.idPersona);
  }

  @Get('adjuntos/:idAdjunto')
  @RequirePermission('CONTABILIDAD.ARCHIVO.READ')
  async ver(@Param('idAdjunto') idAdjunto: string, @Res() response: Response) {
    const { tipo, contenido } = await this.adjuntos.buscar(idAdjunto);
    response
      .set({ 'Content-Type': tipo, 'Content-Length': String(contenido.length), 'Cache-Control': 'private, no-store' })
      .end(contenido);
  }
}
