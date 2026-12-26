import { Body, Controller, Get, Param, Post, Query, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { Idempotente, SolicitudIdempotente } from '../../common/idempotencia/idempotencia.decorator';
import { AulasService } from './aulas.service';
import { ComprasService } from './compras.service';
import { CursosService } from './cursos.service';
import { DeudasService } from './deudas.service';
import { EquipoService } from './equipo.service';
import { ExistenciasService } from './existencias.service';
import { FamiliasService } from './familias.service';
import { PersonasParecidasService } from './personas-parecidas.service';
import { ProveedoresService } from './proveedores.service';

type Datos = Record<string, unknown>;

/** Tareas guiadas: cada POST guarda todo lo suyo o nada, y repetirlo con su clave no duplica. */
@ApiTags('registros')
@ApiCookieAuth()
@Controller('registros')
export class RegistrosController {
  constructor(
    private readonly parecidas: PersonasParecidasService,
    private readonly familias: FamiliasService,
    private readonly equipo: EquipoService,
    private readonly cursos: CursosService,
    private readonly compras: ComprasService,
    private readonly inventario: ExistenciasService,
    private readonly proveedores: ProveedoresService,
    private readonly deudas: DeudasService,
    private readonly aulas: AulasService,
  ) {}

  @Get('personas-parecidas')
  @RequirePermission('PERSONAS.ESTUDIANTE.REGISTRAR')
  personasParecidas(@Query() query: Datos, @Req() request: Request) {
    return this.parecidas.consultar(query, request.user?.idPersona);
  }

  @Post('estudiante')
  @RequirePermission('PERSONAS.ESTUDIANTE.REGISTRAR')
  estudiante(@Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.familias.registrarEstudiante(datos, solicitud);
  }

  @Post('responsable')
  @RequirePermission('PERSONAS.ESTUDIANTE_PADRE.CREATE')
  responsable(@Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.familias.agregarResponsables(datos, solicitud);
  }

  @Post('tutor')
  @RequirePermission('PERSONAS.TUTOR.REGISTRAR')
  tutor(@Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.equipo.registrarTutor(datos, solicitud);
  }

  @Post('personal')
  @RequirePermission('ADMINISTRACION.EMPLEADO.REGISTRAR')
  personal(@Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.equipo.registrarPersonal(datos, solicitud);
  }

  @Get('cursos')
  @RequirePermission('SERVICIOS_EDUCATIVOS.INSCRIPCION_CURSO.CREATE')
  cursosAbiertos() {
    return this.cursos.abiertos();
  }

  @Post('curso')
  @RequirePermission('SERVICIOS_EDUCATIVOS.CURSO_VERSION.CREATE')
  curso(@Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.cursos.registrar(datos, solicitud);
  }

  @Post('matricula')
  @RequirePermission('SERVICIOS_EDUCATIVOS.INSCRIPCION_CURSO.CREATE')
  matricula(@Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.cursos.matricular(datos, solicitud);
  }

  @Get('existencias')
  @RequirePermission('INVENTARIO.BIEN_LOTE.CREATE')
  existencias() {
    return this.inventario.existenciasActuales();
  }

  @Post('compra')
  @RequirePermission('INVENTARIO.BIEN_LOTE.CREATE')
  compra(@Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.compras.registrar(datos, solicitud);
  }

  @Post('ajuste-existencias')
  @RequirePermission('INVENTARIO.MOVIMIENTO_DETALLE.CREATE')
  ajusteExistencias(@Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.inventario.ajustar(datos, solicitud);
  }

  @Post('proveedor')
  @RequirePermission('PERSONAS.PROVEEDOR.CREATE')
  proveedor(@Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.proveedores.registrarProveedor(datos, solicitud);
  }

  @Get('deudas')
  @RequirePermission('DEUDA.DEUDA.READ')
  listarDeudas() {
    return this.deudas.listar();
  }

  @Post('deuda')
  @RequirePermission('DEUDA.DEUDA.CREATE')
  deuda(@Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.deudas.registrar(datos, solicitud);
  }

  @Post('deuda/:id/cuota')
  @RequirePermission('DEUDA.PAGO.CREATE')
  cuota(@Param('id') id: string, @Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.deudas.pagarCuota(id, datos, solicitud);
  }

  @Post('aula')
  @RequirePermission('INFRAESTRUCTURA.ESPACIO.CREATE')
  aula(@Body() datos: Datos, @Idempotente() solicitud: SolicitudIdempotente) {
    return this.aulas.registrar(datos, solicitud);
  }
}
