import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { DataSource } from 'typeorm';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { Idempotente } from '../../../common/idempotencia/idempotencia.decorator';
import type { SolicitudIdempotente } from '../../../common/idempotencia/idempotencia.decorator';
import { hoyLaPaz } from '../../../common/utils/fecha-negocio.util';
import { cuerpo } from '../../agenda/dto/cuerpo.pipe';
import { fechaDeDocumento } from '../cobros.comun';
import { MotivoDto } from '../declaraciones/bandeja.dto';
import { AnularReciboDto, cajasAbiertas } from '../paquetes/salida-de-caja';
import { RebajasLectura } from '../reportes/rebajas.lectura';
import { ReportesCobrosService } from '../reportes/reportes.service';
import { ReversionService } from '../reversion.service';
import { CobrosService } from './cobros.service';
import { CobrarDto, DevolverSaldoDto } from './deudas.dto';
import { DeudasLectura } from './deudas.lectura';
import { DevolucionesService } from './devoluciones.service';
import { ExportarDeudas } from './exportar-deudas';
import { QuienDebeLectura } from './quien-debe.lectura';

/** Lo que deben alumnos y tutores, sus cobros y los reportes de cobranza. */
@ApiTags('cobros')
@ApiCookieAuth()
@Controller('contabilidad')
export class DeudasController {
  constructor(
    private readonly dataSource: DataSource,
    private readonly lectura: DeudasLectura,
    private readonly quienDebe: QuienDebeLectura,
    private readonly reporte: ExportarDeudas,
    private readonly cobros: CobrosService,
    private readonly reportes: ReportesCobrosService,
    private readonly reversion: ReversionService,
    private readonly rebajas: RebajasLectura,
    private readonly devoluciones: DevolucionesService,
  ) {}

  @Get('deudas')
  @RequirePermission('CONTABILIDAD.DEUDA_ALUMNO.READ')
  porAlumno(@Query() query: Record<string, unknown>) {
    return this.quienDebe.listar(this.dataSource, query);
  }

  /** El reporte de cuentas por cobrar, documento por documento y con los mismos filtros, en CSV. Va antes que `deudas/:id`. */
  @Get('deudas/exportar')
  @RequirePermission('CONTABILIDAD.DEUDA_ALUMNO.READ')
  async exportar(@Query() query: Record<string, unknown>, @Res() response: Response) {
    const csv = await this.reporte.csv(query);
    response.attachment(`quien-debe-${hoyLaPaz()}.csv`).type('text/csv; charset=utf-8').send(csv);
  }

  @Get('deudas/:id')
  @RequirePermission('CONTABILIDAD.DEUDA_ALUMNO.READ')
  estadoDeCuenta(@Param('id') id: string) {
    return this.lectura.estadoDeCuenta(this.dataSource, id);
  }

  @Post('deudas/:id/cobros')
  @RequirePermission('CONTABILIDAD.DEUDA_ALUMNO.COBRAR')
  cobrarAlumno(
    @Param('id') id: string,
    @Body(cuerpo(CobrarDto)) datos: Readonly<CobrarDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cobros.cobrar(String(solicitud.idUsuario), { tipo: 'ALUMNO', id }, datos, solicitud);
  }

  /** Entregarle en efectivo lo que pagó de más. Lo hace quien puede anular un cobro. */
  @Post('deudas/:id/devoluciones')
  @RequirePermission('CONTABILIDAD.TRANSACCION.REVERT')
  devolverSaldo(
    @Param('id') id: string,
    @Body(cuerpo(DevolverSaldoDto)) datos: Readonly<DevolverSaldoDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.devoluciones.devolver(String(solicitud.idUsuario), id, datos, solicitud);
  }

  /** De qué cajas puede salir hoy, o ese día, lo que se devuelve en efectivo. */
  @Get('cajas-abiertas')
  @RequirePermission('CONTABILIDAD.DECLARACION.READ')
  async cajasAbiertas(@Req() { user }: Request, @Query('fecha') fecha?: string) {
    const dia = await fechaDeDocumento(this.dataSource, fecha);
    return { fecha: dia, cajas: await cajasAbiertas(this.dataSource, dia, String(user?.idPersona)) };
  }

  @Get('devoluciones/:id')
  @RequirePermission('CONTABILIDAD.DEUDA_ALUMNO.READ')
  devolucion(@Param('id') id: string) {
    return this.devoluciones.una(this.dataSource, id);
  }

  @Post('devoluciones/:id/anular')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.TRANSACCION.REVERT')
  anularDevolucion(
    @Param('id') id: string,
    @Body(cuerpo(MotivoDto)) datos: Readonly<MotivoDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.reversion.anularDevolucion(String(solicitud.idUsuario), id, datos, solicitud);
  }

  @Get('rendicion')
  @RequirePermission('CONTABILIDAD.DECLARACION.READ')
  rendicion() {
    return this.reportes.rendicion();
  }

  @Get('rendicion/:id')
  @RequirePermission('CONTABILIDAD.DECLARACION.READ')
  rendicionDe(@Param('id') id: string) {
    return this.reportes.rendicionDe(id);
  }

  @Post('rendicion/:id/cobros')
  @RequirePermission('CONTABILIDAD.DECLARACION.CONFIRMAR')
  cobrarTutor(
    @Param('id') id: string,
    @Body(cuerpo(CobrarDto)) datos: Readonly<CobrarDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cobros.cobrar(String(solicitud.idUsuario), { tipo: 'TUTOR', id }, datos, solicitud);
  }

  @Get('recibos/:id')
  @RequirePermission('CONTABILIDAD.DEUDA_ALUMNO.READ')
  recibo(@Param('id') id: string) {
    return this.lectura.recibo(this.dataSource, id);
  }

  @Post('recibos/:id/anular')
  @HttpCode(200)
  @RequirePermission('CONTABILIDAD.TRANSACCION.REVERT')
  anularRecibo(
    @Param('id') id: string,
    @Body(cuerpo(AnularReciboDto)) datos: Readonly<AnularReciboDto>,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.reversion.anularRecibo(String(solicitud.idUsuario), id, datos, solicitud);
  }

  /** Rebajas por tutor, con lo que falta autorizar. */
  @Get('rebajas')
  @RequirePermission('CONTABILIDAD.DECLARACION.READ')
  rebajasPorTutor(@Query() query: Record<string, unknown>) {
    return this.rebajas.listar(query);
  }

  @Get('cobranza')
  @RequirePermission('CONTABILIDAD.CUADRE.READ')
  resumen(@Query() query: Record<string, unknown>) {
    return this.reportes.resumen(query);
  }

  @Get('cuadre')
  @RequirePermission('CONTABILIDAD.CUADRE.READ')
  cuadre() {
    return this.reportes.cuadre();
  }
}
