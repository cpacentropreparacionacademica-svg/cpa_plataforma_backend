import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { EsFecha, EsId, EsImporte } from '../../agenda/dto/cuerpo.pipe';

export class AplicarDto {
  @EsId('Uno de los saldos no es válido.')
  id_partida!: string;

  @EsImporte('El importe debe tener hasta dos decimales.')
  importe!: string;
}

/** Sin `aplicar`, el cobro cancela lo más antiguo. */
export class CobrarDto {
  @IsOptional()
  @EsImporte('El efectivo debe ser un importe con hasta dos decimales.')
  efectivo?: string;

  @IsOptional()
  @EsImporte('El QR debe ser un importe con hasta dos decimales.')
  qr?: string;

  @IsOptional()
  @IsString({ message: 'La referencia del QR debe ser un texto.' })
  @MaxLength(80, { message: 'La referencia del QR es demasiado larga.' })
  referencia_qr?: string | null;

  @IsOptional()
  @EsFecha('La fecha no es válida.')
  fecha?: string | null;

  @IsOptional()
  @IsString({ message: 'La observación debe ser un texto.' })
  @MaxLength(200, { message: 'La observación es demasiado larga.' })
  observacion?: string | null;

  @IsOptional()
  @IsArray({ message: 'Indica qué saldos paga.' })
  @ArrayMinSize(1, { message: 'Indica qué saldos paga.' })
  @ArrayMaxSize(100, { message: 'Son demasiados saldos para un solo cobro.' })
  @ValidateNested({ each: true })
  @Type(() => AplicarDto)
  aplicar?: AplicarDto[];
}
