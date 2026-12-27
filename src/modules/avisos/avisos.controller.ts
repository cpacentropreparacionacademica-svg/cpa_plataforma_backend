import { Body, Controller, Get, HttpCode, Post, Put, Query, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticatedOnly } from '../../common/decorators/authenticated-only.decorator';
import type { AuthUser } from '../../common/types/auth-user.type';
import { cuerpo } from '../agenda/dto/cuerpo.pipe';
import { DispositivoDto, LeerAvisosDto, PreferenciasDto, QuitarDispositivoDto } from './avisos.dto';
import { BandejaService } from './bandeja.service';
import { DispositivosService } from './dispositivos.service';
import { EnvioService } from './envio/envio.service';

const quien = ({ user }: Request) => (user as AuthUser).idPersona;

/** Los avisos propios. Ninguna ruta recibe de quién son: lo dice la sesión. */
@ApiTags('avisos')
@ApiCookieAuth()
@Controller('avisos')
@AuthenticatedOnly()
export class AvisosController {
  constructor(
    private readonly bandeja: BandejaService,
    private readonly dispositivos: DispositivosService,
    private readonly envios: EnvioService,
  ) {}

  @Get()
  listar(@Req() request: Request, @Query() query: Record<string, unknown>) {
    return this.bandeja.listar(quien(request), query);
  }

  @Post('leer')
  @HttpCode(200)
  leer(@Req() request: Request, @Body(cuerpo(LeerAvisosDto)) datos: Readonly<LeerAvisosDto>) {
    return this.bandeja.leer(quien(request), datos);
  }

  @Get('preferencias')
  preferencias(@Req() request: Request) {
    return this.bandeja.preferencias(quien(request));
  }

  @Put('preferencias')
  guardarPreferencias(@Req() request: Request, @Body(cuerpo(PreferenciasDto)) datos: Readonly<PreferenciasDto>) {
    return this.bandeja.guardarPreferencias(quien(request), datos);
  }

  @Get('llave')
  llave() {
    return this.envios.llave();
  }

  @Post('dispositivos')
  registrar(@Req() { user }: Request, @Body(cuerpo(DispositivoDto)) datos: Readonly<DispositivoDto>) {
    return this.dispositivos.registrar(user as AuthUser, datos);
  }

  @Post('dispositivos/quitar')
  @HttpCode(200)
  quitar(@Req() request: Request, @Body(cuerpo(QuitarDispositivoDto)) datos: Readonly<QuitarDispositivoDto>) {
    return this.dispositivos.quitar(quien(request), datos);
  }

  @Post('prueba')
  @HttpCode(200)
  probar(@Req() request: Request) {
    return this.bandeja.probar(quien(request));
  }
}
