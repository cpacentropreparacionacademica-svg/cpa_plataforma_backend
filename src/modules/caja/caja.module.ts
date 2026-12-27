import { Module } from '@nestjs/common';
import { CommonModule } from '../../common/common.module';
import { CajaController } from './caja.controller';
import { CajaService } from './caja.service';
import { CajasSinCerrarService } from './cajas-sin-cerrar.service';
import { CierreCajaService } from './cierre-caja.service';
import { CierresCajaController } from './cierres-caja.controller';
import { RevisionCierresService } from './revision-cierres.service';

@Module({
  imports: [CommonModule],
  controllers: [CajaController, CierresCajaController],
  providers: [CajaService, CajasSinCerrarService, CierreCajaService, RevisionCierresService],
  exports: [RevisionCierresService],
})
export class CajaModule {}
