import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { CommonModule } from '../../common/common.module';
import { CobrosModule } from '../cobros/cobros.module';
import { DeclaracionesService } from '../cobros/declaraciones/declaraciones.service';
import { AgendaFondoController } from './agenda-fondo.controller';
import { CursosSinAsistenciaController } from './cursos-sin-asistencia.controller';
import { AgendaController } from './agenda.controller';
import { CitaDelChoqueInterceptor } from './cita-del-choque.interceptor';
import { AsistenciaDeSesionService } from './cursos/asistencia-de-sesion.service';
import { CambiarSesionesService } from './cursos/cambiar-sesiones.service';
import { ChoquesDeCursoService } from './cursos/choques-de-curso';
import { CursosCalendarioController } from './cursos/cursos-calendario.controller';
import { GrupoSiguienteService } from './cursos/grupo-siguiente.service';
import { RepetirCursoService } from './cursos/repetir-curso.service';
import { SesionCursoLectura } from './cursos/sesion-curso.lectura';
import { TutorEstuvoService } from './cursos/tutor-estuvo.service';
import { MiCalendarioController } from './mi-calendario.controller';
import { AcuerdosService } from './servicios/acuerdos.service';
import { AgendaConsultaService } from './servicios/agenda-consulta.service';
import { AvisosTutorService } from './servicios/avisos-tutor.service';
import { AvisosService } from './servicios/avisos.service';
import { CambiarCitasService } from './servicios/cambiar-citas.service';
import { CancelarCitasService } from './servicios/cancelar-citas.service';
import { CierreService } from './servicios/cierre.service';
import { CitasLectura } from './servicios/citas.lectura';
import { CitasRepository } from './servicios/citas.repository';
import { ClasesEnRangoService } from './servicios/clases-en-rango.service';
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
import { ReabrirCitaService } from './servicios/reabrir-cita.service';
import { RebajasService } from './servicios/rebajas.service';
import { ReglasService } from './servicios/reglas.service';
import { RevisarCitaService } from './servicios/revisar-cita.service';
import { SesionAgendaService } from './servicios/sesion-agenda.service';
import { SuspensionesService } from './servicios/suspensiones.service';
import { UnionCobro } from './union-cobro';

@Module({
  imports: [CommonModule, CobrosModule],
  controllers: [
    CursosSinAsistenciaController,
    CursosCalendarioController,
    AgendaController,
    AgendaFondoController,
    MiCalendarioController,
  ],
  providers: [
    { provide: UnionCobro, useExisting: DeclaracionesService },
    { provide: APP_INTERCEPTOR, useClass: CitaDelChoqueInterceptor },
    AcuerdosService,
    AgendaConsultaService,
    AsistenciaDeSesionService,
    AvisosService,
    AvisosTutorService,
    CambiarCitasService,
    CambiarSesionesService,
    CancelarCitasService,
    ChoquesDeCursoService,
    CierreService,
    CitasLectura,
    ClasesEnRangoService,
    CitasRepository,
    CrearCitasService,
    DictadoService,
    DisponibilidadService,
    GrupoSiguienteService,
    HoraFinService,
    InicioAutomaticoService,
    MotorAgendaService,
    OcupacionService,
    OperacionesService,
    PedidoService,
    PreciosService,
    ReabrirCitaService,
    RebajasService,
    ReglasService,
    RepetirCursoService,
    RevisarCitaService,
    SesionAgendaService,
    SesionCursoLectura,
    SuspensionesService,
    TutorEstuvoService,
  ],
  exports: [DictadoService],
})
export class AgendaModule {}
