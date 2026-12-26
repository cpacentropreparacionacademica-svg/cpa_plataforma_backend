import { Module } from '@nestjs/common';
import { CommonModule } from '../../common/common.module';
import { AgendaFondoController } from './agenda-fondo.controller';
import { AgendaController } from './agenda.controller';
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
import { EstadoCitaService } from './servicios/estado-cita.service';
import { MotorAgendaService } from './servicios/motor-agenda.service';
import { OcupacionService } from './servicios/ocupacion.service';
import { OperacionesService } from './servicios/operaciones.service';
import { PedidoService } from './servicios/pedido.service';
import { PreciosService } from './servicios/precios.service';
import { ReglasService } from './servicios/reglas.service';
import { SesionAgendaService } from './servicios/sesion-agenda.service';
import { SinDeclaracion, UnionCobro } from './union-cobro';

@Module({
  imports: [CommonModule],
  controllers: [AgendaController, AgendaFondoController, MiCalendarioController],
  providers: [
    { provide: UnionCobro, useClass: SinDeclaracion },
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
    EstadoCitaService,
    MotorAgendaService,
    OcupacionService,
    OperacionesService,
    PedidoService,
    PreciosService,
    ReglasService,
    SesionAgendaService,
  ],
  exports: [EstadoCitaService],
})
export class AgendaModule {}
