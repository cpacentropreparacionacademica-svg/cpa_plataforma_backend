import { Transform } from 'class-transformer';
import { IsInt, IsNumber, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from 'class-validator';

const recortar = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const comoTexto = ({ value }: { value: unknown }) => (typeof value === 'number' ? String(value) : value);

export class CerrarCajaDto {
  /** Día que se cierra. Sin fecha, hoy. */
  @IsOptional()
  @IsString({ message: 'La fecha debe tener formato YYYY-MM-DD.' })
  fecha?: string;

  /** Hace falta solo si ese día se vendió en más de una tienda. */
  @IsOptional()
  @Transform(comoTexto)
  @Matches(/^[1-9]\d{0,17}$/, { message: 'La tienda elegida no es válida.' })
  id_tienda?: string;

  @IsNumber(
    { maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false },
    { message: 'Escribe cuánto efectivo contaste, con dos decimales como máximo.' },
  )
  @Min(0, { message: 'El efectivo contado no puede ser negativo.' })
  @Max(99999999, { message: 'El efectivo contado es demasiado grande.' })
  efectivo_contado!: number;

  @IsOptional()
  @Transform(recortar)
  @IsString()
  @MaxLength(500, { message: 'El motivo admite hasta 500 letras.' })
  motivo_diferencia?: string;
}

export class RevisarCierreDto {
  /** Cuántos movimientos posteriores vio quien revisa. Si ya hay otros, no se da por revisado. */
  @IsOptional()
  @IsInt()
  @Min(0)
  posteriores?: number;

  @IsOptional()
  @Transform(recortar)
  @IsString()
  @MaxLength(500, { message: 'La nota admite hasta 500 letras.' })
  nota?: string;
}

export class ReabrirCierreDto {
  @Transform(recortar)
  @IsString({ message: 'Explica por qué se reabre este cierre.' })
  @Length(3, 500, { message: 'Explica por qué se reabre este cierre, en 3 a 500 letras.' })
  motivo!: string;
}
