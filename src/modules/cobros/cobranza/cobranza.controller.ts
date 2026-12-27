import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { cuerpo } from '../../agenda/dto/cuerpo.pipe';
import { EstadoDeCuentaService } from './estado-de-cuenta.service';
import { GestionDto } from './gestion.dto';
import { GestionesService } from './gestiones.service';

/** Hablar con quien debe: qué se le dijo, qué respondió y la hoja que se le entrega. */
@ApiTags('cobros')
@ApiCookieAuth()
@Controller('contabilidad/deudas/:id')
export class CobranzaController {
  constructor(
    private readonly gestiones: GestionesService,
    private readonly estados: EstadoDeCuentaService,
  ) {}

  @Get('gestiones')
  @RequirePermission('CONTABILIDAD.COBRANZA.GESTIONAR')
  historial(@Param('id') id: string) {
    return this.gestiones.listar(id);
  }

  @Post('gestiones')
  @RequirePermission('CONTABILIDAD.COBRANZA.GESTIONAR')
  anotar(
    @Param('id') id: string,
    @Body(cuerpo(GestionDto)) datos: Readonly<GestionDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.gestiones.registrar(String(solicitud.idUsuario), id, datos, solicitud);
  }

  /** Para imprimir o compartir. `desde` y `hasta` recortan los movimientos. */
  @Get('estado-de-cuenta')
  @RequirePermission('CONTABILIDAD.DEUDA_ALUMNO.READ')
  estadoDeCuenta(@Param('id') id: string, @Query() query: Record<string, unknown>) {
    return this.estados.de(id, query);
  }
}
