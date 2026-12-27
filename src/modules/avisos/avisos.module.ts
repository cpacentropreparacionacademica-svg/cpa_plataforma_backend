import { Module } from '@nestjs/common';
import { AgendaModule } from '../agenda/agenda.module';
import { AvisosController } from './avisos.controller';
import { BandejaService } from './bandeja.service';
import { DispositivosService } from './dispositivos.service';
import { EnvioService } from './envio/envio.service';
import { Transporte } from './envio/transporte';
import { GenerarAvisosService } from './generar-avisos.service';
import { RelojService } from './reloj.service';

@Module({
  imports: [AgendaModule],
  controllers: [AvisosController],
  providers: [BandejaService, DispositivosService, EnvioService, GenerarAvisosService, RelojService, Transporte],
})
export class AvisosModule {}
