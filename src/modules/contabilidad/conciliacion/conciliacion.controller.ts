import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente, SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { Fila } from '../gestion/gestion.comun';
import { AsientosDelBancoService } from './asientos-del-banco.service';
import { CierreBancarioService } from './cierre-bancario.service';
import { EmparejamientosService } from './emparejamientos.service';
import { PropuestasService } from './propuestas.service';
import { ReglasService } from './reglas.service';

const VER = 'CONTABILIDAD.CONCILIACION.READ';
const GESTIONAR = 'CONTABILIDAD.CONCILIACION.GESTIONAR';

/** Emparejar el banco con el libro, registrar lo que falta y cerrar cada mes. */
@ApiTags('contabilidad-conciliacion')
@ApiCookieAuth()
@Controller('contabilidad/conciliacion')
export class ConciliacionController {
  constructor(
    private readonly propuestas: PropuestasService,
    private readonly emparejamientos: EmparejamientosService,
    private readonly asientos: AsientosDelBancoService,
    private readonly reglas: ReglasService,
    private readonly cierres: CierreBancarioService,
  ) {}

  @Get('cuentas/:id/propuestas')
  @RequirePermission(VER)
  proponer(@Param('id') id: string, @Query() query: Fila) {
    return this.propuestas.listar(id, query);
  }

  @Post('cuentas/:id/confirmar-seguros')
  @RequirePermission(GESTIONAR)
  confirmar(@Param('id') id: string, @Body() body: Fila, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.emparejamientos.confirmarSeguros(id, body, solicitud);
  }

  @Get('cuentas/:id/emparejamientos')
  @RequirePermission(VER)
  listar(@Param('id') id: string, @Query() query: Fila) {
    return this.emparejamientos.listar(id, query);
  }

  @Post('cuentas/:id/emparejamientos')
  @RequirePermission(GESTIONAR)
  emparejar(@Param('id') id: string, @Body() body: Fila, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.emparejamientos.emparejar(id, body, solicitud);
  }

  @Post('emparejamientos/:id/deshacer')
  @RequirePermission(GESTIONAR)
  deshacer(@Param('id') id: string, @Body() body: Fila, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.emparejamientos.deshacer(id, body, solicitud);
  }

  /** Todo lo que se confirmó junto con ese. */
  @Post('emparejamientos/:id/deshacer-lote')
  @RequirePermission(GESTIONAR)
  deshacerLote(@Param('id') id: string, @Body() body: Fila, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.emparejamientos.deshacer(id, body, solicitud, true);
  }

  @Post('cuentas/:id/asientos')
  @RequirePermission(GESTIONAR)
  asentar(@Param('id') id: string, @Body() body: Fila, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.asientos.registrar(id, body, solicitud);
  }

  @Get('cuentas/:id/avisos')
  @RequirePermission(VER)
  avisos(@Param('id') id: string) {
    return this.propuestas.avisos(id);
  }

  @Post('cuentas/:id/avisos/visto')
  @HttpCode(200)
  @RequirePermission(GESTIONAR)
  marcarAviso(@Param('id') id: string, @Body() body: Fila, @Req() request: Request) {
    return this.reglas.marcarAviso(id, body, request.user?.idPersona);
  }

  @Get('reglas')
  @RequirePermission(VER)
  verReglas() {
    return this.reglas.listar();
  }

  @Put('reglas/:id')
  @RequirePermission(GESTIONAR)
  editarRegla(@Param('id') id: string, @Body() body: Fila) {
    return this.reglas.editar(id, body);
  }

  @Post('reglas/:id/eliminar')
  @HttpCode(200)
  @RequirePermission(GESTIONAR)
  borrarRegla(@Param('id') id: string) {
    return this.reglas.eliminar(id);
  }

  @Get('cuentas/:id/meses')
  @RequirePermission(VER)
  meses(@Param('id') id: string) {
    return this.cierres.meses(id);
  }

  @Get('cuentas/:id/resumen')
  @RequirePermission(VER)
  resumen(@Param('id') id: string, @Query('mes') mes: string) {
    return this.cierres.resumen(id, mes);
  }

  @Post('cuentas/:id/cerrar')
  @RequirePermission(GESTIONAR)
  cerrar(@Param('id') id: string, @Body() body: Fila, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.cierres.cerrar(id, body, solicitud);
  }

  @Post('cierres/:id/reabrir')
  @RequirePermission('CONTABILIDAD.CONCILIACION.REABRIR')
  reabrir(@Param('id') id: string, @Body() body: Fila, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.cierres.reabrir(id, body, solicitud);
  }
}
