import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export const ESTADOS_ASISTENCIA = ['Asistió', 'Tardanza', 'Falta', 'Justificado', 'En línea'];

export class MarcaAsistenciaDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  id_estudiante!: number;

  @IsIn(ESTADOS_ASISTENCIA, { message: `La asistencia debe ser: ${ESTADOS_ASISTENCIA.join(', ')}.` })
  estado_asistencia!: string;

  /** Lo que la persona tenía a la vista; `null`, sin marcar. Sin él no se compara. */
  @IsOptional()
  @IsIn(ESTADOS_ASISTENCIA, { message: `La asistencia que veías debe ser: ${ESTADOS_ASISTENCIA.join(', ')}.` })
  antes?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  observaciones?: string;
}

export class RegistrarAsistenciaDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => MarcaAsistenciaDto)
  asistencias!: MarcaAsistenciaDto[];
}
