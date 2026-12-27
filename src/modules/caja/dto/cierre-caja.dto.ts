import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

const recortar = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const comoTexto = ({ value }: { value: unknown }) => (typeof value === 'number' ? String(value) : value);

/** Un motivo dice algo: al menos tres letras o números. Espacios, puntos o caracteres invisibles no explican. */
const EXPLICA = /^(?:[^\p{L}\p{N}]*[\p{L}\p{N}]){3}/u;
export const explica = (motivo?: string): boolean => EXPLICA.test(motivo ?? '');

/** Bolivianos y centavos. `1e-7` no es un importe, y el validador falla al contarle los decimales. */
const Importe = (cual: string, mensaje: string) =>
  applyDecorators(
    Transform(({ value }: { value: unknown }) =>
      typeof value === 'number' && /e/.test(`${value}`) ? Number.NaN : value,
    ),
    IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false }, { message: mensaje }),
    Min(0, { message: `${cual} no puede ser negativo.` }),
    Max(99999999, { message: `${cual} es demasiado grande.` }),
  );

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

  /** Todo lo que hay en el cajón, con el fondo de cambio si se declara. */
  @Importe('El efectivo contado', 'Escribe cuánto efectivo contaste, con dos decimales como máximo.')
  efectivo_contado!: number;

  /** Con cuánto cambio empezó. Sin decirlo, cero. */
  @IsOptional()
  @Importe('El fondo de cambio', 'Escribe con cuánto cambio empezaste, con dos decimales como máximo.')
  fondo_cambio?: number;

  @IsOptional()
  @Transform(recortar)
  @IsString()
  @MaxLength(500, { message: 'El motivo admite hasta 500 letras.' })
  motivo_diferencia?: string;
}

/** La caja de quien ya no está. */
export class CerrarCajaAjenaDto extends CerrarCajaDto {
  @Transform(comoTexto)
  @Matches(/^[1-9]\d{0,17}$/, { message: 'Elige de quién es la caja.' })
  id_cajero!: string;

  @Transform(recortar)
  @IsString({ message: 'Escribe por qué no la cierra su cajero.' })
  @Matches(EXPLICA, { message: 'Escribe por qué no la cierra su cajero, en 3 a 500 letras.' })
  @MaxLength(500, { message: 'El motivo admite hasta 500 letras.' })
  motivo!: string;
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
  @Matches(EXPLICA, { message: 'Explica por qué se reabre este cierre, en 3 a 500 letras.' })
  @MaxLength(500, { message: 'El motivo admite hasta 500 letras.' })
  motivo!: string;
}
