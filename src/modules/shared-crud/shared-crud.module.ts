import { Module } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { CommonModule } from '../../common/common.module';
import { UPLOAD_OPTIONS } from '../../common/files/spreadsheet-file.util';
import { CrudService } from './crud.service';

@Module({
  // Se reexporta para que los límites alcancen a los controladores de cada módulo que usa
  // el CRUD: `AnyFilesInterceptor()` toma las opciones del módulo donde se resuelve.
  imports: [CommonModule, MulterModule.register(UPLOAD_OPTIONS)],
  providers: [CrudService],
  exports: [CrudService, MulterModule],
})
export class SharedCrudModule {}
