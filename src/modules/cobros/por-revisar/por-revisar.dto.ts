import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, ValidateNested } from 'class-validator';
import { EsId } from '../../agenda/dto/cuerpo.pipe';

export const TIPOS_POR_REVISAR = [
  'COBRO',
  'CLASE',
  'MATRICULA',
  'PAQUETE',
  'REBAJA',
  'CASTIGO',
  'HORAS_A_FAVOR',
  'CIERRE_CAJA',
] as const;
export type TipoPorRevisar = (typeof TIPOS_POR_REVISAR)[number];

export class DocumentoPorRevisarDto {
  @IsIn(TIPOS_POR_REVISAR, { message: 'Ese tipo de documento no existe.' })
  tipo!: TipoPorRevisar;

  @EsId('Uno de los documentos no es válido.')
  id!: string;

  @IsInt({ message: 'Falta la versión de un documento.' })
  version_fila!: number;
}

export class CheckDto {
  @IsArray({ message: 'Elige al menos un documento.' })
  @ArrayMinSize(1, { message: 'Elige al menos un documento.' })
  @ArrayMaxSize(100, { message: 'Revisa hasta 100 a la vez.' })
  @ValidateNested({ each: true })
  @Type(() => DocumentoPorRevisarDto)
  documentos!: DocumentoPorRevisarDto[];
}
