import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { CommonModule } from '../../common/common.module';
import { CobrosModule } from '../cobros/cobros.module';
import { DeclaracionesService } from '../cobros/declaraciones/declaraciones.service';
import { AgendaFondoController } from './agenda-fondo.controller';
import { CursosSinAsistenciaController } from './cursos-sin-asistencia.controller';
import { AgendaController } from './agenda.controller';
import { CitaDelChoqueInterceptor } from './cita-del-choque.interceptor';
import { MiCalendarioController } from './mi-calendario.controller';
import { AgendaConsultaService } from './servicios/agenda-consulta.service';
import { AvisosService } from './servicios/avisos.service';
import { CambiarCitasService } from './servicios/cambiar-citas.service';
import { CancelarCitasService } from './servicios/cancelar-citas.service';
import { CierreService } from './servicios/cierre.service';
import { CitasLectura } from './servicios/citas.lectura';
import { CitasRepository } from './servicios/citas.repository';
import { CrearCitasService } from './servicios/crear-citas.service';
import { DictadoService } from './servicios/dictado.service';
import { DisponibilidadService } from './servicios/disponibilidad.service';
import { HoraFinService } from './servicios/hora-fin.service';
import { InicioAutomaticoService } from './servicios/inicio-automatico.service';
import { MotorAgendaService } from './servicios/motor-agenda.service';
import { OcupacionService } from './servicios/ocupacion.service';
import { OperacionesService } from './servicios/operaciones.service';
import { PedidoService } from './servicios/pedido.service';
import { PreciosService } from './servicios/precios.service';
import { RebajasService } from './servicios/rebajas.service';
import { ReglasService } from './servicios/reglas.service';
import { RevisarCitaService } from './servicios/revisar-cita.service';
import { SesionAgendaService } from './servicios/sesion-agenda.service';
import { UnionCobro } from './union-cobro';

@Module({
  imports: [CommonModule, CobrosModule],
  controllers: [CursosSinAsistenciaController, AgendaController, AgendaFondoController, MiCalendarioController],
  providers: [
    { provide: UnionCobro, useExisting: DeclaracionesService },
    { provide: APP_INTERCEPTOR, useClass: CitaDelChoqueInterceptor },
    AgendaConsultaService,
    AvisosService,
    CambiarCitasService,
    CancelarCitasService,
    CierreService,
    CitasLectura,
    CitasRepository,
    CrearCitasService,
    DictadoService,
    DisponibilidadService,
    HoraFinService,
    InicioAutomaticoService,
    MotorAgendaService,
    OcupacionService,
    OperacionesService,
    PedidoService,
    PreciosService,
    RebajasService,
    ReglasService,
    RevisarCitaService,
    SesionAgendaService,
  ],
  exports: [DictadoService],
})
export class AgendaModule {}
