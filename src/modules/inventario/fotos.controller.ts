import { Body, Controller, Get, Param, Post, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { IsString, MaxLength } from 'class-validator';
import { Request, Response } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { FotosService } from './fotos.service';

export class SubirFotoDto {
  @IsString({ message: 'imagen: falta la foto.' })
  @MaxLength(900_000, { message: 'imagen: la foto pesa demasiado.' })
  imagen!: string;
}

/** Va antes que InventarioController, cuyas rutas comodín capturarían `inventario/fotos`. */
@ApiTags('inventario')
@Controller('inventario')
export class FotosController {
  constructor(private readonly fotos: FotosService) {}

  @Post('fotos')
  @RequirePermission('INVENTARIO.BIEN.UPDATE')
  subir(@Body() { imagen }: SubirFotoDto, @Req() request: Request) {
    return this.fotos.guardar(imagen, request.user?.idPersona);
  }

  /**
   * Sin sesión porque la pide una etiqueta `<img>`, que en la app del celular no lleva la clave. El id es al
   * azar: no se pueden recorrer. Una foto nunca cambia, así que el equipo la guarda y no la vuelve a pedir.
   */
  @Public()
  @Get('fotos/:idFoto')
  async ver(@Param('idFoto') idFoto: string, @Res() response: Response) {
    const { tipo, contenido } = await this.fotos.buscar(idFoto);
    response
      .set({
        'Content-Type': tipo,
        'Content-Length': String(contenido.length),
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      })
      .end(contenido);
  }
}
