import { Module } from '@nestjs/common';
import { CommonModule } from '../../common/common.module';
import { CajaController } from './caja.controller';
import { CajaService } from './caja.service';

@Module({ imports: [CommonModule], controllers: [CajaController], providers: [CajaService] })
export class CajaModule {}
