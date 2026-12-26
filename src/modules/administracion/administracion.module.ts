import { Module } from '@nestjs/common';
import { SharedCrudModule } from '../shared-crud/shared-crud.module';
import { CommonModule } from '../../common/common.module';
import { ContabilidadModule } from '../contabilidad/contabilidad.module';
import { AdministracionController } from './administracion.controller';
import { AdministracionLifecycleService } from './administracion-lifecycle.service';
import { PagoEmpleadoService } from './pago-empleado.service';

@Module({
  imports: [SharedCrudModule, CommonModule, ContabilidadModule],
  controllers: [AdministracionController],
  providers: [AdministracionLifecycleService, PagoEmpleadoService],
  exports: [AdministracionLifecycleService],
})
export class AdministracionModule {}
