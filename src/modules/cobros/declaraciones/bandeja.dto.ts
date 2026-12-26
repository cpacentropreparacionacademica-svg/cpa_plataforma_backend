import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsInt, IsOptional, ValidateIf, ValidateNested } from 'class-validator';
import { EsFecha, EsId, EsImporte, EsMotivo } from '../../agenda/dto/cuerpo.pipe';

const VERSION = 'Falta la versión de la declaración que estabas viendo.';
const EFECTIVO = 'El efectivo recibido debe ser un importe con hasta dos decimales.';
const QR = 'El QR recibido debe ser un importe con hasta dos decimales.';

export class ContarDto {
  @IsInt({ message: VERSION })
  version_fila!: number;

  @EsImporte(EFECTIVO)
  efectivo_recibido!: string;

  @EsImporte(QR)
  qr_recibido!: string;
}

/** Sin importes se usa lo que ya se contó. `null` es «sin contar», no cero. */
export class ConfirmarDto {
  @IsInt({ message: VERSION })
  version_fila!: number;

  @IsOptional()
  @EsImporte(EFECTIVO)
  efectivo_recibido?: string | null;

  @IsOptional()
  @EsImporte(QR)
  qr_recibido?: string | null;

  /** Obligatorio si el efectivo contado no es el declarado. */
  @IsOptional()
  @EsMotivo('Escribe por qué el efectivo no coincide (de 3 a 200 letras).')
  motivo_diferencia?: string | null;

  /** Solo si el periodo de la clase ya se cerró: con qué fecha se asienta. */
  @IsOptional()
  @EsFecha('La fecha contable no es válida.')
  fecha_contable?: string | null;
}

export class ObservarDto {
  @IsInt({ message: VERSION })
  version_fila!: number;

  @EsMotivo('Escribe qué debe revisar el tutor (de 3 a 200 letras).')
  motivo!: string;

  @IsOptional()
  @EsImporte(EFECTIVO)
  efectivo_recibido?: string | null;

  @IsOptional()
  @EsImporte(QR)
  qr_recibido?: string | null;
}

/** El importe reemplaza lo que hubiera: cero deja de usar el saldo. */
export class SaldoAFavorDto {
  @IsInt({ message: VERSION })
  version_fila!: number;

  @EsId('Elige al alumno.')
  id_estudiante!: string;

  @EsImporte('El importe debe tener hasta dos decimales.')
  importe!: string;
}

export class UnaDeVariasDto extends ConfirmarDto {
  @EsId('Una de las declaraciones no es válida.')
  id!: string;
}

export class ConfirmarVariasDto {
  @IsArray({ message: 'Elige al menos una declaración.' })
  @ArrayMinSize(1, { message: 'Elige al menos una declaración.' })
  @ArrayMaxSize(50, { message: 'Confirma hasta 50 a la vez.' })
  @ValidateNested({ each: true })
  @Type(() => UnaDeVariasDto)
  declaraciones!: UnaDeVariasDto[];
}

export class MotivoDto {
  @EsMotivo('Escribe el motivo (de 3 a 200 letras).')
  motivo!: string;

  @ValidateIf((cuerpo: MotivoDto) => cuerpo.fecha !== undefined && cuerpo.fecha !== null)
  @EsFecha('La fecha no es válida.')
  fecha?: string | null;
}
