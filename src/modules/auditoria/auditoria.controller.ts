import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { AuditoriaService } from './auditoria.service';

@ApiTags('auditoria')
@ApiCookieAuth()
@RequirePermission('AUDITORIA.VER')
@Controller('auditoria')
export class AuditoriaController {
  constructor(private readonly auditoria: AuditoriaService) {}

  @Get()
  listar(@Query() query: Record<string, unknown>) {
    return this.auditoria.listar(query);
  }

  @Get(':id')
  obtener(@Param('id') id: string) {
    return this.auditoria.obtener(id);
  }
}
