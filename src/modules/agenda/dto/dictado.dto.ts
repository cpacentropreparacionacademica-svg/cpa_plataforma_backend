import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { EsId, EsImporte, EsMomento, EsMotivo } from './cuerpo.pipe';

const SIN_VERSION = 'Falta la versión de la clase que estabas viendo.';
const EN_LUGAR = 'Escribe por qué lo haces en lugar del tutor (de 3 a 200 letras).';

/**
 * Lo declarado por alumno. La etapa 3 usa `falta` y conserva el resto tal como llegó; el cuadre
 * y el saldo de paquete los comprueba quien registre la declaración (etapa 4).
 */
export class AlumnoCierreDto {
  @EsId('Uno de los alumnos no es válido.')
  id!: string;

  @IsBoolean({ message: 'Indica si el alumno faltó.' })
  falta!: boolean;

  @IsOptional()
  @EsImporte('El efectivo debe ser un importe con hasta dos decimales.')
  efectivo?: string;

  @IsOptional()
  @EsImporte('El QR debe ser un importe con hasta dos decimales.')
  qr?: string;

  @IsOptional()
  @IsString({ message: 'La referencia del QR debe ser un texto.' })
  @MaxLength(80, { message: 'La referencia del QR es demasiado larga.' })
  referencia_qr?: string | null;

  /** De cuánto fue el pago por QR entero, si se reparte con otra clase, un paquete o un recibo. */
  @IsOptional()
  @EsImporte('El total del pago por QR debe ser un importe con hasta dos decimales.')
  qr_total?: string | null;

  @IsOptional()
  @IsInt({ message: 'Los minutos de paquete deben ser un número entero.' })
  @Min(0, { message: 'Los minutos de paquete no pueden ser negativos.' })
  minutos_paquete?: number;

  /** Cuánto se paga con lo que ya tenía a favor. Nunca se usa sin que alguien lo elija. */
  @IsOptional()
  @EsImporte('El saldo a favor debe ser un importe con hasta dos decimales.')
  saldo_a_favor?: string;

  @IsOptional()
  @EsImporte('Lo que queda debiendo debe ser un importe con hasta dos decimales.')
  debe?: string;

  /** Lo que pagó por encima y se confirma dejar a su favor: tiene que ser exactamente la diferencia. */
  @IsOptional()
  @EsImporte('Lo que queda a favor debe ser un importe con hasta dos decimales.')
  queda_a_favor?: string;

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
}

class ConAlumnosDto {
  @IsArray({ message: 'Falta lo declarado por cada alumno.' })
  @ArrayMinSize(1, { message: 'Falta lo declarado por cada alumno.' })
  @ArrayMaxSize(30, { message: 'Hay alumnos de más.' })
  @ValidateNested({ each: true })
  @Type(() => AlumnoCierreDto)
  alumnos!: AlumnoCierreDto[];
}

export class IniciarTutorDto {
  @IsInt({ message: SIN_VERSION })
  version!: number;
}
export class IniciarAgendaDto extends IniciarTutorDto {
  @EsMotivo(EN_LUGAR)
  motivo_en_lugar!: string;
}

export class NadieVinoAgendaDto extends IniciarAgendaDto {
  /** Obligatorio si la clase es de otro día: queda marcada como atrasada. */
  @IsOptional()
  @EsMotivo('Escribe por qué se registra tarde (de 3 a 200 letras).')
  atraso_motivo?: string | null;
}

export class VolverAProgramadaDto extends IniciarTutorDto {
  @EsMotivo('Escribe por qué la clase vuelve a programarse (de 3 a 200 letras).')
  motivo!: string;
}

export class BorradorCierreDto extends ConAlumnosDto {
  @EsId('Vuelve a abrir el cierre de la clase.')
  id_cierre!: string;
}

class ConHoraDeFinDto extends ConAlumnosDto {
  /** Corrige la hora anotada al tocar terminar. El tutor explica por qué en `motivo_correccion`. */
  @IsOptional()
  @EsMomento('La hora real de fin no es válida.')
  hora_fin_real?: string | null;

  @IsOptional()
  @EsMotivo('Escribe por qué corriges la hora de fin (de 3 a 200 letras).')
  motivo_correccion?: string | null;
}

export class CerrarTutorDto extends ConHoraDeFinDto {
  @IsInt({ message: SIN_VERSION })
  version!: number;

  @IsOptional()
  @EsId('Vuelve a abrir el cierre de la clase.')
  id_cierre?: string | null;

  @IsOptional()
  @EsMomento('La hora de fin no es válida.')
  hora_fin_dispositivo?: string | null;
}
export class CerrarAgendaDto extends CerrarTutorDto {
  @EsMotivo(EN_LUGAR)
  motivo_en_lugar!: string;
}

/** Sin `hora_fin_real`, la hora no cambia. */
export class CorregirTutorDto extends ConHoraDeFinDto {
  @IsInt({ message: SIN_VERSION })
  version!: number;
}
export class CorregirAgendaDto extends CorregirTutorDto {
  @EsMotivo(EN_LUGAR)
  motivo_en_lugar!: string;
}

export class RegistrarDictadaDto extends ConAlumnosDto {
  @IsInt({ message: SIN_VERSION })
  version!: number;

  @EsMotivo(EN_LUGAR)
  motivo_en_lugar!: string;

  @EsMomento('Indica a qué hora empezó de verdad.')
  hora_inicio_real!: string;

  @EsMomento('Indica a qué hora terminó de verdad.')
  hora_fin_real!: string;
}
