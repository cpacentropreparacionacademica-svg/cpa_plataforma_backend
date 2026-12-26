import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { EsFecha, EsId, EsImporte, EsMotivo } from '../../agenda/dto/cuerpo.pipe';

export class PeriodoLiquidacionDto {
  @EsId('Elige al tutor.')
  id_tutor!: string;

  @EsFecha('Indica desde qué fecha.')
  desde!: string;

  @EsFecha('Indica hasta qué fecha.')
  hasta!: string;

  /** Clases del parte anterior al calendario: se pagan por la regla vigente en su fecha (`fn_pago_hora_tutor`). */
  @IsOptional()
  @IsBoolean({ message: 'Indica si se incluyen las clases sin calendario.' })
  incluir_sin_calendario?: boolean;
}

export class PrepararLiquidacionDto extends PeriodoLiquidacionDto {
  @IsOptional()
  @Matches(/^-?\d{1,8}(\.\d{1,2})?$/, { message: 'El ajuste debe ser un importe con hasta dos decimales.' })
  ajuste?: string | null;

  @IsOptional()
  @EsMotivo('Escribe el motivo del ajuste (de 3 a 200 letras).')
  motivo_ajuste?: string | null;

  /** Ya revisó los ajustes del mismo periodo y las horas de curso no se pagaron con ellos. */
  @IsOptional()
  @IsBoolean({ message: 'Confirma si revisaste los ajustes del periodo.' })
  confirma_ajustes?: boolean;
}

export class CursoPagadoAparteDto {
  @IsArray({ message: 'Elige las clases del curso.' })
  @ArrayNotEmpty({ message: 'Elige las clases del curso.' })
  @ArrayMaxSize(200, { message: 'Son demasiadas clases a la vez.' })
  @Matches(/^[1-9]\d{0,17}$/, { each: true, message: 'Una de las clases no es válida.' })
  sesiones!: string[];

  @EsMotivo('Escribe con qué se pagaron (de 3 a 200 letras).')
  motivo!: string;
}

export class AprobarLiquidacionDto {
  @IsInt({ message: 'Falta la versión de la liquidación que estabas viendo.' })
  version_fila!: number;

  @IsOptional()
  @EsFecha('La fecha no es válida.')
  fecha?: string | null;
}

export class PagarLiquidacionDto extends AprobarLiquidacionDto {
  @IsIn(['EFECTIVO', 'TRANSFERENCIA'], { message: 'Elige si se paga en efectivo o por transferencia.' })
  medio!: 'EFECTIVO' | 'TRANSFERENCIA';

  /** Se pide siempre, aunque sea 0: descontar es una decisión, no un efecto. */
  @EsImporte('Indica cuánto se descuenta por efectivo no entregado (0 si nada).')
  descuento_faltantes!: string;

  @IsOptional()
  @IsString({ message: 'La referencia debe ser un texto.' })
  @MaxLength(120, { message: 'La referencia es demasiado larga.' })
  referencia?: string | null;
}
