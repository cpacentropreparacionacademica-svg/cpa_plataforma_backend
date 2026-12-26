import { Body, Controller, Get, Param, Post, Query, Res } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { Idempotente, SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import type { AlcancePersona } from '../../common/propiedad/alcance-tutor';
import { RecursoPropioService } from '../../common/propiedad/recurso-propio.service';
import { Alcance, SoloLoMio } from '../../common/propiedad/solo-lo-mio.decorator';
import { hoyLaPaz } from '../../common/utils/fecha-negocio.util';
import { CajaService } from './caja.service';
import { CierreCajaService } from './cierre-caja.service';
import { CerrarCajaDto } from './dto/cierre-caja.dto';
import { MIS_CIERRES, MIS_MOVIMIENTOS, MIS_PAQUETES, MIS_VENTAS } from './recursos-propios';

type Consulta = Record<string, unknown>;
const VER = 'CAJA.MIS_VENTAS.VER';

/** Mi caja. Ninguna ruta recibe de quién son las ventas: lo dice la sesión. */
@ApiTags('caja')
@ApiCookieAuth()
@Controller('caja')
export class CajaController {
  constructor(
    private readonly propios: RecursoPropioService,
    private readonly caja: CajaService,
    private readonly cierres: CierreCajaService,
  ) {}

  @Get('resumen')
  @SoloLoMio(VER, 'persona')
  resumen(@Alcance() alcance: AlcancePersona, @Query('fecha') fecha?: string) {
    return this.caja.resumen(alcance, fecha);
  }

  @Get('ventas')
  @SoloLoMio(VER, 'persona')
  ventas(@Alcance() alcance: AlcancePersona, @Query() query: Consulta) {
    return this.propios.listar(MIS_VENTAS, alcance, query);
  }

  @Get('ventas/exportar')
  @SoloLoMio(VER, 'persona')
  async exportar(@Alcance() alcance: AlcancePersona, @Query() query: Consulta, @Res() response: Response) {
    const csv = await this.propios.exportarCsv(MIS_VENTAS, alcance, query);
    response.attachment(`mis-ventas-${hoyLaPaz()}.csv`).type('text/csv; charset=utf-8').send(csv);
  }

  @Get('ventas/:id')
  @SoloLoMio(VER, 'persona')
  venta(@Alcance() alcance: AlcancePersona, @Param('id') id: string) {
    return this.caja.venta(alcance, id);
  }

  @Get('movimientos')
  @SoloLoMio(VER, 'persona')
  movimientos(@Alcance() alcance: AlcancePersona, @Query() query: Consulta) {
    return this.propios.listar(MIS_MOVIMIENTOS, alcance, query);
  }

  @Get('movimientos/:id')
  @SoloLoMio(VER, 'persona')
  movimiento(@Alcance() alcance: AlcancePersona, @Param('id') id: string) {
    return this.propios.obtener(MIS_MOVIMIENTOS, alcance, id);
  }

  /** Los paquetes de horas que vendí. */
  @Get('paquetes')
  @SoloLoMio(VER, 'persona')
  paquetes(@Alcance() alcance: AlcancePersona, @Query() query: Consulta) {
    return this.propios.listar(MIS_PAQUETES, alcance, query);
  }

  @Get('paquetes/:id')
  @SoloLoMio(VER, 'persona')
  paquete(@Alcance() alcance: AlcancePersona, @Param('id') id: string) {
    return this.propios.obtener(MIS_PAQUETES, alcance, id);
  }

  @Get('cierres')
  @SoloLoMio(VER, 'persona')
  misCierres(@Alcance() alcance: AlcancePersona, @Query() query: Consulta) {
    return this.propios.listar(MIS_CIERRES, alcance, query);
  }

  /** Lo esperado y lo ya cerrado de un día, por tienda. */
  @Get('cierres/dia')
  @SoloLoMio(VER, 'persona')
  delDia(@Alcance() alcance: AlcancePersona, @Query('fecha') fecha?: string) {
    return this.cierres.delDia(alcance, fecha);
  }

  @Get('cierres/:id')
  @SoloLoMio(VER, 'persona')
  cierre(@Alcance() alcance: AlcancePersona, @Param('id') id: string) {
    return this.propios.obtener(MIS_CIERRES, alcance, id);
  }

  @Post('cierres')
  @SoloLoMio('CAJA.MI_CIERRE.CERRAR', 'persona')
  cerrar(
    @Alcance() alcance: AlcancePersona,
    @Body() dto: CerrarCajaDto,
    @Idempotente() solicitud: SolicitudIdempotente,
  ) {
    return this.cierres.cerrar(alcance, dto, solicitud);
  }
}
