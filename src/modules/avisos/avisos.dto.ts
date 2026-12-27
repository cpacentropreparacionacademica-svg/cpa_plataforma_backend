import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { EsId } from '../agenda/dto/cuerpo.pipe';

const SI_O_NO = { message: 'Indica sí o no.' };

export class LeerAvisosDto {
  @IsOptional()
  @IsArray({ message: 'Indica qué avisos leíste.' })
  @ArrayMaxSize(200, { message: 'Son demasiados avisos de una vez.' })
  @EsId('Uno de los avisos no es válido.', { each: true })
  ids?: string[];

  @IsOptional()
  @IsBoolean(SI_O_NO)
  todos?: boolean;
}

/** Lo que no llega queda como estaba. */
export class PreferenciasDto {
  @IsOptional()
  @IsBoolean(SI_O_NO)
  clase_pronto?: boolean;

  @IsOptional()
  @IsIn([5, 10, 15, 30, 60], { message: 'Elige 5, 10, 15, 30 o 60 minutos antes.' })
  minutos_antes?: number;

  @IsOptional()
  @IsBoolean(SI_O_NO)
  clase_empieza?: boolean;

  @IsOptional()
  @IsBoolean(SI_O_NO)
  pendientes?: boolean;

  @IsOptional()
  @IsBoolean(SI_O_NO)
  curso_termina?: boolean;
}

const TEXTO = { message: 'El dato del dispositivo no es válido.' };

export class QuitarDispositivoDto {
  @IsOptional()
  @IsString(TEXTO)
  @MaxLength(1000, TEXTO)
  endpoint?: string;

  @IsOptional()
  @IsString(TEXTO)
  @MaxLength(200, TEXTO)
  token?: string;
}

export class DispositivoDto extends QuitarDispositivoDto {
  @IsIn(['WEB', 'IOS'], { message: 'Indica si es un navegador o un iPhone.' })
  canal!: 'WEB' | 'IOS';

  @IsOptional()
  @IsString(TEXTO)
  @MaxLength(100, TEXTO)
  p256dh?: string;

  @IsOptional()
  @IsString(TEXTO)
  @MaxLength(40, TEXTO)
  auth?: string;

  @IsOptional()
  @IsString({ message: 'El nombre del dispositivo debe ser un texto.' })
  @MaxLength(80, { message: 'El nombre del dispositivo es demasiado largo.' })
  nombre?: string;
}
