import { Body, Controller, Get, HttpCode, Param, Post, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { AuthenticatedOnly } from '../../../common/decorators/authenticated-only.decorator';
import { Public } from '../../../common/decorators/public.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { IngresoEquipoDto, RegistrarEquipoDto } from './equipos.dto';
import { EquiposService } from './equipos.service';

/** Entrar con el rostro: el teléfono guarda una credencial y la cambia por una sesión. */
@ApiTags('auth')
@Controller('auth')
export class EquiposController {
  constructor(private readonly equipos: EquiposService) {}

  @Public()
  @Post('publicAuth/login-equipo')
  ingresar(@Body() { credencial }: IngresoEquipoDto, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    return this.equipos.ingresar(credencial, { ip: request.ip, userAgent: request.header('user-agent') }, response);
  }

  @AuthenticatedOnly()
  @Post('privateAuth/equipos')
  registrar(@Body() { nombre }: RegistrarEquipoDto, @Req() request: Request) {
    return this.equipos.registrar(request.user!, nombre);
  }

  @AuthenticatedOnly()
  @Get('privateAuth/equipos')
  listar(@Req() request: Request) {
    return this.equipos.listar(request.user!);
  }

  /** El propio; con permiso de asignar claves, también el de otra persona. */
  @AuthenticatedOnly()
  @HttpCode(200)
  @Post('privateAuth/equipos/:id/quitar')
  quitar(@Param('id') id: string, @Req() request: Request) {
    return this.equipos.quitar(request.user!, id);
  }

  @RequirePermission('SISTEMA.USUARIOS.RESET_PASSWORD')
  @Get('usuarios/:idPersona/equipos')
  listarDe(@Param('idPersona') idPersona: string, @Req() request: Request) {
    return this.equipos.listarDe(request.user!, /^[1-9]\d{0,17}$/.test(idPersona) ? idPersona : '0');
  }
}
