import { BadRequestException, Body, Controller, Get, Param, Post, Put, Query, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AccesoService } from './acceso.service';
import { SelectorPersonasService } from './selector-personas.service';
import { CambiarRolesDto, CrearAccesoDto } from './dto/acceso.dto';

/** Se registra antes que el CRUD de personas y seguridad, que atraparía estas rutas. */
@ApiTags('acceso')
@ApiCookieAuth()
@Controller()
export class AccesoController {
  constructor(
    private readonly acceso: AccesoService,
    private readonly selector: SelectorPersonasService,
  ) {}

  @Get('personas/selector')
  @RequirePermission('PERSONAS.SELECTOR.READ')
  buscar(@Query() query: Record<string, unknown>) {
    return this.selector.buscar(query);
  }

  @Get('personas/acceso/candidatos')
  @RequirePermission('PERSONAS.USUARIO.REGISTRAR')
  candidatos(@Query() query: Record<string, unknown>) {
    return this.acceso.candidatos(query);
  }

  @Post('personas/acceso')
  @RequirePermission('PERSONAS.USUARIO.REGISTRAR')
  crear(@Body() body: CrearAccesoDto, @Req() request: Request) {
    return this.acceso.crear(body, request.user?.idPersona);
  }

  @Get('seguridad/roles-asignables')
  @RequirePermission('SISTEMA.ROLES.VER')
  roles(@Req() request: Request) {
    return this.acceso.rolesAsignables(request.user!.idPersona);
  }

  @Put('seguridad/usuarios/:idPersona/roles')
  @RequirePermission('SISTEMA.USUARIOS.ASIGNAR_ROL')
  cambiarRoles(@Param('idPersona') idPersona: string, @Body() body: CambiarRolesDto, @Req() request: Request) {
    if (!/^[1-9]\d{0,17}$/.test(idPersona)) throw new BadRequestException('El identificador del usuario no es válido.');
    return this.acceso.cambiarRoles(idPersona, body.roles, request.user?.idPersona);
  }
}
