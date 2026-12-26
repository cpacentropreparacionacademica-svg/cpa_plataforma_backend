import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsDefined,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type { AlcanceSerie } from '../dominio/tipos';
import { EsFecha, EsHora, EsId, EsImporte, EsMotivo } from './cuerpo.pipe';

const ALCANCES = ['ESTA', 'SIGUIENTES', 'TODAS'];
const MAXIMO_ALUMNOS = 30;

export class RepeticionDto {
  @IsArray({ message: 'Elige los días en que se repite.' })
  @ArrayMinSize(1, { message: 'Elige al menos un día.' })
  @ArrayMaxSize(7, { message: 'Hay días de más.' })
  @ArrayUnique({ message: 'Hay un día repetido.' })
  @IsInt({ each: true, message: 'Los días van de 1 (lunes) a 7 (domingo).' })
  @Min(1, { each: true, message: 'Los días van de 1 (lunes) a 7 (domingo).' })
  @Max(7, { each: true, message: 'Los días van de 1 (lunes) a 7 (domingo).' })
  dias!: number[];

  @EsFecha('Indica hasta qué fecha se repite.')
  hasta!: string;

  @IsOptional()
  @IsArray({ message: 'Las fechas que se saltan deben ser una lista.' })
  @ArrayMaxSize(400, { message: 'Hay demasiadas fechas para saltar.' })
  @EsFecha('Una de las fechas que se saltan no es válida.', { each: true })
  excepto?: string[];
}

/** Campos que se pueden cambiar. Ausente = no cambia. */
export class CambiosCitaTutorDto {
  @ValidateIf((_, valor) => valor !== undefined)
  @EsId('Elige la materia.')
  id_materia?: string;

  @ValidateIf((_, valor) => valor !== undefined)
  @EsId('Elige el aula.')
  id_aula?: string;

  @ValidateIf((_, valor) => valor !== undefined)
  @MaxLength(40, { message: 'Elige el motivo de la clase.' })
  motivo?: string;

  @ValidateIf((_, valor) => valor !== undefined)
  @IsArray({ message: 'Elige al menos un alumno.' })
  @ArrayMinSize(1, { message: 'Elige al menos un alumno.' })
  @ArrayMaxSize(MAXIMO_ALUMNOS, { message: `Una clase admite hasta ${MAXIMO_ALUMNOS} alumnos.` })
  @ArrayUnique({ message: 'Hay un alumno repetido.' })
  @EsId('Uno de los alumnos no es válido.', { each: true })
  alumnos?: string[];

  @ValidateIf((_, valor) => valor !== undefined)
  @EsFecha('Indica la fecha de la clase.')
  fecha?: string;

  @ValidateIf((_, valor) => valor !== undefined)
  @EsHora('Indica a qué hora empieza (HH:mm).')
  hora_inicio?: string;

  @ValidateIf((_, valor) => valor !== undefined)
  @EsHora('Indica a qué hora termina (HH:mm).')
  hora_fin?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => RepeticionDto)
  repeticion?: RepeticionDto | null;
}

export class CambiosCitaAgendaDto extends CambiosCitaTutorDto {
  @ValidateIf((_, valor) => valor !== undefined)
  @EsId('Elige el tutor.')
  id_tutor?: string;

  @IsOptional()
  @EsMotivo('Escribe por qué se registra tarde (de 3 a 200 letras).')
  motivo_atraso?: string | null;
}

export class RevisarCitaTutorDto extends CambiosCitaTutorDto {
  @IsOptional()
  @EsId('La clase indicada no es válida.')
  id_cita?: string | null;
}

export class RevisarCitaAgendaDto extends CambiosCitaAgendaDto {
  @IsOptional()
  @EsId('La clase indicada no es válida.')
  id_cita?: string | null;
}

export class CambiarCitaTutorDto {
  @IsInt({ message: 'Falta la versión de la clase que estabas viendo.' })
  version!: number;

  @IsOptional()
  @IsIn(ALCANCES, { message: `alcance debe ser ${ALCANCES.join(', ')}.` })
  alcance?: AlcanceSerie;

  @IsDefined({ message: 'Indica qué cambia.' })
  @IsObject({ message: 'Indica qué cambia.' })
  @ValidateNested()
  @Type(() => CambiosCitaTutorDto)
  cambios!: CambiosCitaTutorDto;
}

export class CambiarCitaAgendaDto {
  @IsInt({ message: 'Falta la versión de la clase que estabas viendo.' })
  version!: number;

  @IsOptional()
  @IsIn(ALCANCES, { message: `alcance debe ser ${ALCANCES.join(', ')}.` })
  alcance?: AlcanceSerie;

  @IsDefined({ message: 'Indica qué cambia.' })
  @IsObject({ message: 'Indica qué cambia.' })
  @ValidateNested()
  @Type(() => CambiosCitaAgendaDto)
  cambios!: CambiosCitaAgendaDto;
}

export class CancelarCitaDto {
  @IsInt({ message: 'Falta la versión de la clase que estabas viendo.' })
  version!: number;

  @IsOptional()
  @IsIn(ALCANCES, { message: `alcance debe ser ${ALCANCES.join(', ')}.` })
  alcance?: AlcanceSerie;

  @IsDefined({ message: 'Elige el motivo de la cancelación.' })
  @MaxLength(40, { message: 'Elige el motivo de la cancelación.' })
  motivo!: string;

  @IsOptional()
  @EsMotivo('El detalle debe tener de 3 a 200 letras.')
  detalle?: string | null;
}

export class ReprogramarCitaTutorDto {
  @IsInt({ message: 'Falta la versión de la clase que estabas viendo.' })
  version!: number;

  @EsMotivo('Escribe por qué se reprograma (de 3 a 200 letras).')
  motivo!: string;

  @EsFecha('Indica la fecha nueva.')
  fecha!: string;

  @EsHora('Indica a qué hora empieza (HH:mm).')
  hora_inicio!: string;

  @EsHora('Indica a qué hora termina (HH:mm).')
  hora_fin!: string;

  @ValidateIf((_, valor) => valor !== undefined)
  @EsId('Elige el aula.')
  id_aula?: string;
}

export class ReprogramarCitaAgendaDto extends ReprogramarCitaTutorDto {
  @ValidateIf((_, valor) => valor !== undefined)
  @EsId('Elige el tutor.')
  id_tutor?: string;
}

export class DescuentoDto {
  @IsInt({ message: 'Falta la versión de la clase que estabas viendo.' })
  version!: number;

  @EsId('Elige el alumno.')
  id_estudiante!: string;

  @EsImporte('El descuento debe ser un importe con hasta dos decimales.')
  monto!: string;

  /** Vacío al quitar un descuento. El servicio lo exige si el monto es mayor que cero. */
  @ValidateIf((_, valor) => typeof valor !== 'string' || valor.trim() !== '')
  @IsOptional()
  @EsMotivo('Escribe el motivo del descuento (de 3 a 200 letras).')
  motivo?: string | null;
}
