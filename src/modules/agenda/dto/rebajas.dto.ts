import { IsBoolean, IsInt, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';
import { EsId, EsImporte, EsMotivo } from './cuerpo.pipe';

/** Lo acordado con un alumno: su total, o lo que se le rebaja. Reemplaza lo anterior. */
export class DescuentoDto {
  @IsInt({ message: 'Falta la versión de la clase que estabas viendo.' })
  version!: number;

  @EsId('Elige el alumno.')
  id_estudiante!: string;

  /** Lo que se acordó cobrar en vez del precio de lista. Ausente: vale lo que ya estaba acordado. */
  @IsOptional()
  @EsImporte('El total acordado debe ser un importe con hasta dos decimales.')
  total_acordado?: string | null;

  /** Código de `configuracion.motivos_rebaja`. */
  @IsOptional()
  @IsString({ message: 'Elige el motivo de la rebaja.' })
  @MaxLength(40, { message: 'Elige el motivo de la rebaja.' })
  motivo_rebaja?: string | null;

  @IsOptional()
  @EsMotivo('Escribe por qué se rebaja (de 3 a 200 letras).')
  detalle_rebaja?: string | null;

  /** Otra forma de decir lo mismo: cuánto se rebaja. No va junto con `total_acordado`. */
  @IsOptional()
  @EsImporte('El descuento debe ser un importe con hasta dos decimales.')
  monto?: string | null;

  /** Vacío al quitar un descuento. El servicio lo exige si el monto es mayor que cero. */
  @ValidateIf((_, valor) => typeof valor !== 'string' || valor.trim() !== '')
  @IsOptional()
  @EsMotivo('Escribe el motivo del descuento (de 3 a 200 letras).')
  motivo?: string | null;
}

export class ResolverRebajaDto {
  @IsInt({ message: 'Falta la versión de la clase que estabas viendo.' })
  version!: number;

  @EsId('Elige el alumno.')
  id_estudiante!: string;

  @IsBoolean({ message: 'Indica si apruebas la rebaja.' })
  aprobar!: boolean;

  /** Obligatorio al rechazar. */
  @IsOptional()
  @EsMotivo('Escribe por qué (de 3 a 200 letras).')
  motivo?: string | null;
}
