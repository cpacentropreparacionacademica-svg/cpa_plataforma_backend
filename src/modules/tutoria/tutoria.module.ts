import { Module } from '@nestjs/common';
import { CommonModule } from '../../common/common.module';
import { TutoriaController } from './tutoria.controller';
import { TutoriaService } from './tutoria.service';

@Module({ imports: [CommonModule], controllers: [TutoriaController], providers: [TutoriaService] })
export class TutoriaModule {}
