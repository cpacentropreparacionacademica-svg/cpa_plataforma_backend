import { Controller, Get, Query } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { OpcionesService } from './opciones.service';

/** Listas para los formularios. Requiere sesión; no expone datos del centro. */
@ApiTags('catalogos')
@ApiCookieAuth()
@Controller('catalogos')
export class CatalogosController {
  constructor(private readonly opciones: OpcionesService) {}

  @Get('opciones')
  listarOpciones(@Query('recurso') recurso?: string) {
    return this.opciones.listar(recurso);
  }
}
