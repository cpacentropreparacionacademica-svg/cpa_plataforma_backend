import { Body, Controller, Get, HttpCode, Param, Post, Put, Req, Res } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente, SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { AperturaService } from './apertura.service';
import { BalancesService } from './balances.service';
import { CalculoCierreService } from './calculo-cierre.service';
import { CierreService } from './cierre.service';
import { ControlService } from './control.service';
import { Fila } from './gestion.comun';
import { GestionesService } from './gestiones.service';
import { ReaperturaService } from './reapertura.service';

const VER = 'CONTABILIDAD.GESTION.READ';
const GESTIONAR = 'CONTABILIDAD.GESTION.GESTIONAR';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Año contable: apertura, ajustes, lista de control, cierre y reapertura. */
@ApiTags('contabilidad-gestiones')
@ApiCookieAuth()
@Controller('contabilidad/gestiones')
export class GestionesController {
  constructor(
    private readonly gestiones: GestionesService,
    private readonly aperturas: AperturaService,
    private readonly balances: BalancesService,
    private readonly control: ControlService,
    private readonly calculos: CalculoCierreService,
    private readonly cierres: CierreService,
    private readonly reaperturas: ReaperturaService,
  ) {}

  @Get()
  @RequirePermission(VER)
  listar() {
    return this.gestiones.listar();
  }

  @Get('sugerida')
  @RequirePermission(VER)
  sugerida() {
    return this.gestiones.sugerida();
  }

  @Post()
  @RequirePermission(GESTIONAR)
  crear(@Body() body: Fila, @Req() request: Request) {
    return this.gestiones.crear(body, request.user?.idPersona);
  }

  @Get(':id')
  @RequirePermission(VER)
  obtener(@Param('id') id: string) {
    return this.gestiones.obtener(id);
  }

  @Put(':id')
  @RequirePermission(GESTIONAR)
  editar(@Param('id') id: string, @Body() body: Fila, @Req() request: Request) {
    return this.gestiones.editar(id, body, request.user?.idPersona);
  }

  @Get(':id/apertura')
  @RequirePermission(VER)
  apertura(@Param('id') id: string) {
    return this.balances.apertura(id);
  }

  @Put(':id/apertura')
  @RequirePermission(GESTIONAR)
  corregirApertura(@Param('id') id: string, @Body() body: Fila, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.aperturas.corregir(id, body, solicitud);
  }

  @Get(':id/apertura/exportar')
  @RequirePermission(VER)
  exportarApertura(@Param('id') id: string, @Res() response: Response) {
    return this.exportar(id, 'apertura', response);
  }

  @Get(':id/ajustes')
  @RequirePermission(VER)
  ajustes(@Param('id') id: string) {
    return this.aperturas.listarAjustes(id);
  }

  @Post(':id/ajustes')
  @RequirePermission(GESTIONAR)
  ajustar(@Param('id') id: string, @Body() body: Fila, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.aperturas.ajustar(id, body, solicitud);
  }

  @Get(':id/control')
  @RequirePermission(VER)
  verControl(@Param('id') id: string) {
    return this.control.obtener(id);
  }

  @Post(':id/control/:codigo')
  @HttpCode(200)
  @RequirePermission(GESTIONAR)
  marcar(@Param('id') id: string, @Param('codigo') codigo: string, @Body() body: Fila, @Req() request: Request) {
    return this.control.marcar(id, codigo, body, request.user?.idPersona);
  }

  @Get(':id/previa')
  @RequirePermission(VER)
  previa(@Param('id') id: string) {
    return this.calculos.previa(id);
  }

  @Post(':id/cerrar')
  @RequirePermission('CONTABILIDAD.GESTION.CERRAR')
  cerrar(@Param('id') id: string, @Body() body: Fila, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.cierres.cerrar(id, body, solicitud);
  }

  @Post(':id/reabrir')
  @RequirePermission('CONTABILIDAD.GESTION.REABRIR')
  reabrir(@Param('id') id: string, @Body() body: Fila, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.reaperturas.reabrir(id, body, solicitud);
  }

  @Get(':id/cierres')
  @RequirePermission(VER)
  listarCierres(@Param('id') id: string) {
    return this.reaperturas.listar(id);
  }

  @Get(':id/balance-cierre')
  @RequirePermission(VER)
  balanceCierre(@Param('id') id: string) {
    return this.balances.cierre(id);
  }

  @Get(':id/balance-cierre/exportar')
  @RequirePermission(VER)
  exportarCierre(@Param('id') id: string, @Res() response: Response) {
    return this.exportar(id, 'cierre', response);
  }

  private async exportar(id: string, tipo: 'apertura' | 'cierre', response: Response): Promise<void> {
    const { archivo, nombre } = await this.balances.exportar(id, tipo);
    response.attachment(nombre).type(XLSX_MIME).send(archivo);
  }
}
