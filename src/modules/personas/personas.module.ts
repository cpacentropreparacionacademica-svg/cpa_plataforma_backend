import { Module } from '@nestjs/common';
import { SharedCrudModule } from '../shared-crud/shared-crud.module';
import { CommonModule } from '../../common/common.module';
import { AccesoController } from './acceso.controller';
import { AccesoService } from './acceso.service';
import { PersonasController } from './personas.controller';
import { SelectorPersonasService } from './selector-personas.service';
import { PersonasLifecycleService } from './personas-lifecycle.service';

@Module({
  imports: [SharedCrudModule, CommonModule],
  controllers: [AccesoController, PersonasController],
  providers: [AccesoService, SelectorPersonasService, PersonasLifecycleService],
  exports: [AccesoService, PersonasLifecycleService],
})
export class PersonasModule {}
