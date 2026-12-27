import { OmitType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { EsFecha, EsHora, EsId, EsMomento, EsMotivo } from './cuerpo.pipe';

export class TramoDto {
  @IsInt({ message: 'El día va de 1 (lunes) a 7 (domingo).' })
  @Min(1, { message: 'El día va de 1 (lunes) a 7 (domingo).' })
  @Max(7, { message: 'El día va de 1 (lunes) a 7 (domingo).' })
  dia!: number;

  @EsHora('Indica desde qué hora (HH:mm).')
  hora_inicio!: string;

  @EsHora('Indica hasta qué hora (HH:mm).')
  hora_fin!: string;
}

export class DisponibilidadTutorDto {
  @IsInt({ message: 'Falta la versión del horario que estabas viendo.' })
  version!: number;

  @IsArray({ message: 'Los tramos deben ser una lista.' })
  @ArrayMaxSize(70, { message: 'Hay demasiados tramos.' })
  @ValidateNested({ each: true })
  @Type(() => TramoDto)
  tramos!: TramoDto[];
}
export class DisponibilidadAgendaDto extends DisponibilidadTutorDto {
  @EsId('Elige el tutor.')
  id_tutor!: string;
}

export class BloqueoTutorDto {
  @EsMomento('Indica desde cuándo.')
  desde!: string;

  @EsMomento('Indica hasta cuándo.')
  hasta!: string;

  @EsMotivo('Escribe el motivo del bloqueo (de 3 a 200 letras).')
  motivo!: string;

  /** Se admiten para que las dos puertas reciban lo mismo; solo valen los propios. */
  @IsOptional()
  @IsIn(['TUTOR'], { message: 'Solo puedes bloquear tu propio tiempo.' })
  tipo?: 'TUTOR' | 'AULA';

  @IsOptional()
  @EsId('Solo puedes bloquear tu propio tiempo.')
  id_recurso?: string;
}
export class BloqueoAgendaDto extends OmitType(BloqueoTutorDto, ['tipo', 'id_recurso'] as const) {
  @IsIn(['TUTOR', 'AULA'], { message: 'El bloqueo es de un TUTOR o de un AULA.' })
  tipo!: 'TUTOR' | 'AULA';

  @EsId('Elige a quién se bloquea.')
  id_recurso!: string;
}

export class FeriadoDto {
  @EsFecha('Indica la fecha del feriado.')
  fecha!: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @Matches(/^[\s\S]{3,120}$/, { message: 'Escribe el nombre del feriado (de 3 a 120 letras).' })
  nombre!: string;
}

export class RangoDto {
  @EsFecha('Indica el primer día.')
  desde!: string;

  @EsFecha('Indica el último día.')
  hasta!: string;
}
export class SuspenderDto extends RangoDto {
  @EsMotivo('Escribe por qué se suspenden las clases (de 3 a 200 letras).')
  detalle!: string;

  /** La de la lista que se mostró: si las clases cambiaron, hay que verla otra vez. */
  @IsString({ message: 'Revisa primero qué clases se cancelarían.' })
  @Length(1, 64, { message: 'Revisa primero qué clases se cancelarían.' })
  revision!: string;

  @IsOptional()
  @IsArray({ message: 'Las clases que se saltan deben ser una lista.' })
  @ArrayMaxSize(2000, { message: 'Hay demasiadas clases para saltar.' })
  @EsId('Una de las clases que se saltan no es válida.', { each: true })
  saltar_citas?: string[] | null;

  @IsOptional()
  @IsArray({ message: 'Las clases que se saltan deben ser una lista.' })
  @ArrayMaxSize(2000, { message: 'Hay demasiadas clases para saltar.' })
  @EsId('Una de las clases que se saltan no es válida.', { each: true })
  saltar_sesiones?: string[] | null;
}
