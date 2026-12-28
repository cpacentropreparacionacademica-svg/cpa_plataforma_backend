import { Body, Controller, HttpCode, Post, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { AuthenticatedOnly } from '../../../common/decorators/authenticated-only.decorator';
import { Public } from '../../../common/decorators/public.decorator';
import { ActivarLlaveDto, IngresoLlaveDto, RenovarLlaveDto } from './equipos.dto';
import { LlavesService } from './llaves.service';

/** Entrar con la huella o el rostro desde el navegador del celular. Se listan y se quitan con los demás equipos. */
@ApiTags('auth')
@Controller('auth')
export class LlavesController {
  constructor(private readonly llaves: LlavesService) {}

  @AuthenticatedOnly()
  @HttpCode(200)
  @Post('privateAuth/equipos/llave/opciones')
  opcionesParaActivar(@Req() request: Request) {
    return this.llaves.opcionesParaActivar(request.user!);
  }

  @AuthenticatedOnly()
  @Post('privateAuth/equipos/llave')
  activar(@Body() { nombre, respuesta }: ActivarLlaveDto, @Req() request: Request) {
    return this.llaves.activar(request.user!, nombre, respuesta);
  }

  @AuthenticatedOnly()
  @HttpCode(200)
  @Post('privateAuth/equipos/llave/renovar')
  renovar(@Body() { credencial }: RenovarLlaveDto, @Req() request: Request) {
    return this.llaves.renovar(request.user!, credencial);
  }

  @Public()
  @HttpCode(200)
  @Post('publicAuth/login-llave/opciones')
  opcionesParaEntrar() {
    return this.llaves.opcionesParaEntrar();
  }

  @Public()
  @Post('publicAuth/login-llave')
  ingresar(@Body() { respuesta }: IngresoLlaveDto, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    return this.llaves.ingresar(respuesta, { ip: request.ip, userAgent: request.header('user-agent') }, response);
  }
}
