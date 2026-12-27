import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDefined,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import type { AlcanceSerie } from '../dominio/tipos';
import { EsFecha, EsHora, EsId, EsMotivo } from '../dto/cuerpo.pipe';

const ALCANCES: AlcanceSerie[] = ['ESTA', 'SIGUIENTES', 'TODAS'];
export const MODALIDADES = ['Presencial', 'Online', 'Híbrido'];
const llego = (_: unknown, valor: unknown) => valor !== undefined;
/** `null` quita el tutor o el aula; ausente, no cambia. */
const llegoAlgo = (_: unknown, valor: unknown) => valor !== undefined && valor !== null;

export class CambiosSesionDto {
  @ValidateIf(llego)
  @EsFecha('Indica la fecha de la clase.')
  fecha?: string;

  @ValidateIf(llego)
  @EsHora('Indica a qué hora empieza (HH:mm).')
  hora_inicio?: string;

  @ValidateIf(llego)
  @EsHora('Indica a qué hora termina (HH:mm).')
  hora_fin?: string;

  @ValidateIf(llegoAlgo)
  @EsId('Elige el tutor.')
  id_tutor?: string | null;

  @ValidateIf(llegoAlgo)
  @EsId('Elige el aula.')
  id_aula?: string | null;

  @ValidateIf(llego)
  @IsIn(MODALIDADES, { message: `modalidad debe ser ${MODALIDADES.join(', ')}.` })
  modalidad?: string;
}

export class CambiarSesionDto {
  @IsInt({ message: 'Falta la versión de la clase que estabas viendo.' })
  version!: number;

  @IsOptional()
  @IsIn(ALCANCES, { message: `alcance debe ser ${ALCANCES.join(', ')}.` })
  alcance?: AlcanceSerie;

  @IsDefined({ message: 'Indica qué cambia.' })
  @IsObject({ message: 'Indica qué cambia.' })
  @ValidateNested()
  @Type(() => CambiosSesionDto)
  cambios!: CambiosSesionDto;

  @IsOptional()
  @IsArray({ message: 'Las fechas que se saltan deben ser una lista.' })
  @ArrayMaxSize(300, { message: 'Hay demasiadas fechas para saltar.' })
  @EsFecha('Una de las fechas que se saltan no es válida.', { each: true })
  saltar?: string[];

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' && !value.trim() ? null : value))
  @EsMotivo('El motivo debe tener de 3 a 200 letras.')
  motivo?: string | null;
}

export class TutorEstuvoDto {
  @IsInt({ message: 'Falta la versión de la clase que estabas viendo.' })
  version!: number;

  /** `false`: no estuvo y no se le paga; pide `motivo`. */
  @IsBoolean({ message: 'Indica si el tutor estuvo.' })
  estuvo!: boolean;

  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' && !value.trim() ? null : value))
  @EsMotivo('El motivo debe tener de 3 a 200 letras.')
  motivo?: string | null;
}

export class CancelarSesionDto {
  @IsInt({ message: 'Falta la versión de la clase que estabas viendo.' })
  version!: number;

  @IsOptional()
  @IsIn(ALCANCES, { message: `alcance debe ser ${ALCANCES.join(', ')}.` })
  alcance?: AlcanceSerie;

  @EsMotivo('Escribe por qué se cancela (de 3 a 200 letras).')
  motivo!: string;
}
