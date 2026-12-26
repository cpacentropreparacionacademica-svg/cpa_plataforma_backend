import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { EsFecha, EsId, EsImporte, EsMotivo } from '../../agenda/dto/cuerpo.pipe';

const VERSION = 'Falta la versión del paquete que estabas viendo.';

/** Cómo se pagó: la suma debe ser el precio. */
export class PagoPaqueteDto {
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

  /** De cuánto fue el pago por QR entero, si se reparte con una clase, otro paquete o un recibo. */
  @IsOptional()
  @EsImporte('El total del pago por QR debe ser un importe con hasta dos decimales.')
  qr_total?: string | null;

  @IsOptional()
  @EsImporte('Lo que queda debiendo debe ser un importe con hasta dos decimales.')
  debe?: string;

  /** Lo que pagó por encima y se confirma dejar a su favor: tiene que ser exactamente la diferencia. */
  @IsOptional()
  @EsImporte('Lo que queda a favor debe ser un importe con hasta dos decimales.')
  queda_a_favor?: string;
}

export class CorregirPaqueteDto extends PagoPaqueteDto {
  @IsInt({ message: VERSION })
  version_fila!: number;

  @IsOptional()
  @IsString({ message: 'La nota debe ser un texto.' })
  @MaxLength(200, { message: 'La nota es demasiado larga.' })
  motivo?: string | null;
}

/** Lo que llegó de verdad. Si no es lo vendido, se observa. */
export class ConfirmarPaqueteDto {
  @IsInt({ message: VERSION })
  version_fila!: number;

  @EsImporte('El efectivo recibido debe ser un importe con hasta dos decimales.')
  efectivo_recibido!: string;

  @EsImporte('El QR recibido debe ser un importe con hasta dos decimales.')
  qr_recibido!: string;

  /** Solo si el periodo de la venta ya se cerró: con qué fecha se asienta. */
  @IsOptional()
  @EsFecha('La fecha contable no es válida.')
  fecha_contable?: string | null;
}

export class ObservarPaqueteDto {
  @IsInt({ message: VERSION })
  version_fila!: number;

  @EsMotivo('Escribe qué se debe revisar de la venta (de 3 a 200 letras).')
  motivo!: string;
}

/** Del catálogo (`id_paquete`) o a medida (`minutos` y `precio`). Lo pagado debe sumar el precio. */
export class VenderPaqueteDto extends PagoPaqueteDto {
  @EsId('Elige al alumno.')
  id_estudiante!: string;

  @IsOptional()
  @EsId('Ese paquete no es válido.')
  id_paquete?: string | null;

  @IsOptional()
  @IsInt({ message: 'Las horas se indican en minutos enteros.' })
  @Min(1, { message: 'El paquete debe tener al menos un minuto.' })
  @Max(60000, { message: 'Son demasiadas horas para un paquete.' })
  minutos?: number | null;

  @IsOptional()
  @EsImporte('El precio debe ser un importe con hasta dos decimales.')
  precio?: string | null;

  /** En qué caja entra. Solo cuenta si quien vende cierra caja; sin enviarla, la única tienda activa. */
  @IsOptional()
  @EsId('Elige una tienda válida.')
  id_tienda?: string | null;

  @IsOptional()
  @EsFecha('La fecha de venta no es válida.')
  fecha?: string | null;

  /** Sin enviarla, la de su catálogo o la de las reglas. `null`: no vence. */
  @IsOptional()
  @EsFecha('La fecha de vencimiento no es válida.')
  vence?: string | null;

  @IsOptional()
  @IsString({ message: 'La observación debe ser un texto.' })
  @MaxLength(200, { message: 'La observación es demasiado larga.' })
  observacion?: string | null;

  /** Ya hay uno igual registrado hace un momento y se confirma que este es otro. */
  @IsOptional()
  @IsBoolean({ message: 'Confirma si es otro o deja de enviarlo.' })
  es_otra?: boolean;
}

export class ProrrogarPaqueteDto {
  @EsFecha('Indica la nueva fecha de vencimiento.')
  vence!: string;

  @EsMotivo('Escribe por qué se prorroga (de 3 a 200 letras).')
  motivo!: string;
}

export class VencerPaquetesDto {
  @IsArray({ message: 'Elige al menos un paquete vencido.' })
  @ArrayMinSize(1, { message: 'Elige al menos un paquete vencido.' })
  @ArrayMaxSize(100, { message: 'Registra hasta 100 a la vez.' })
  @EsId('Uno de los paquetes no es válido.', { each: true })
  paquetes!: string[];

  @IsOptional()
  @EsFecha('La fecha no es válida.')
  fecha?: string | null;
}
