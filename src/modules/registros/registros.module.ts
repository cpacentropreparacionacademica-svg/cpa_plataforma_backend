import { Module } from '@nestjs/common';
import { CommonModule } from '../../common/common.module';
import { AdministracionModule } from '../administracion/administracion.module';
import { PersonasModule } from '../personas/personas.module';
import { AulasService } from './aulas.service';
import { ComprasService } from './compras.service';
import { CursosService } from './cursos.service';
import { DeudasService } from './deudas.service';
import { EquipoService } from './equipo.service';
import { FamiliasService } from './familias.service';
import { PersonasParecidasService } from './personas-parecidas.service';
import { RegistroService } from './registro.service';
import { RegistrosController } from './registros.controller';

@Module({
  imports: [CommonModule, PersonasModule, AdministracionModule],
  controllers: [RegistrosController],
  providers: [
    RegistroService,
    PersonasParecidasService,
    FamiliasService,
    EquipoService,
    CursosService,
    ComprasService,
    DeudasService,
    AulasService,
  ],
})
export class RegistrosModule {}
