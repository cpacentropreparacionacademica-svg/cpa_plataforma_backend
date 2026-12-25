import { Module } from '@nestjs/common';
import { CatalogosController } from './catalogos.controller';
import { OpcionesService } from './opciones.service';

@Module({ controllers: [CatalogosController], providers: [OpcionesService] })
export class CatalogosModule {}
